// Image generation paid from the account's Rome credits. Rome Cloud holds the
// image model's credential and charges each image. Contract:
// docs/concepts/rome-cloud.md#rome-credits.

import { readFile, stat } from "node:fs/promises";
import type {
  ImageGenerationProvider,
  ImageGenerationRequest,
  ImageProviderAvailability,
  ImageProviderGenerateResult,
} from "@rome-os/app-runtime";
import { sniffImageMimeType } from "../../lib/image-mime.js";
import { createLogger } from "../../logger.js";

const log = createLogger("rome-credits-image-provider");

/** Above the gateway's own 230-second deadline, so its answer arrives first. */
const REQUEST_TIMEOUT_MS = 240_000;

/** Rome Cloud's limit on one request's input images, before base64. */
const MAX_INPUT_BYTES = 20 * 1024 * 1024;

const TOO_LARGE = "the input images are larger than 20 MB in all";

/** The input image types Rome Cloud accepts. */
const INPUT_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export const ROME_CREDITS_IMAGE_PROVIDER = {
  id: "rome-credits",
  displayName: "Rome credits",
} as const;

const SIGN_IN_REMEDY = "Sign in to Rome Cloud, then retry.";
const CONNECT_REMEDY = "Connect Codex under AI tools, then retry.";

/** How this instance reaches Rome Cloud as itself. */
export interface RomeCloudImagesCaller {
  origin: string;
  /** A bearer for one request, or null when none is available right now. */
  bearer: () => Promise<string | null>;
}

export interface RomeCreditsImageProviderDeps {
  /** Null while the instance is not signed in to Rome Cloud. */
  caller: () => RomeCloudImagesCaller | null;
  fetchImpl?: typeof fetch;
}

const unavailable = (reason: string, remedy: string): ImageProviderGenerateResult => ({
  status: "unavailable",
  reason,
  remedy,
});

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

async function readInputImages(
  paths: string[],
): Promise<Array<{ data: string; mimeType: string }> | { error: string }> {
  const images: Array<{ data: string; mimeType: string }> = [];
  let total = 0;
  for (const path of paths) {
    let bytes: Buffer;
    try {
      // The size is checked before the read, so a file over the limit is never
      // loaded into the main process.
      total += (await stat(path)).size;
      if (total > MAX_INPUT_BYTES) return { error: TOO_LARGE };
      bytes = await readFile(path);
    } catch {
      return { error: `input image could not be read: ${path}` };
    }
    // The type comes from the bytes, so a file with the wrong extension is
    // sent under its real type, and an empty or non-image file is refused here.
    const mimeType = sniffImageMimeType(bytes);
    if (!mimeType || !INPUT_MIME_TYPES.has(mimeType)) {
      return { error: `input image must be a PNG, JPEG or WebP image: ${path}` };
    }
    images.push({ data: bytes.toString("base64"), mimeType });
  }
  return images;
}

/**
 * Sorts a refusal from Rome Cloud. `unavailable` means the account cannot pay
 * for an image here, so another provider may serve the request. `failed` means
 * this request was tried and refused, and carries Rome Cloud's message.
 */
function refusal(status: number, code: string | null, message: string | null) {
  if (code === "insufficient_credits") {
    return unavailable("Rome credits are used up", CONNECT_REMEDY);
  }
  if (code === "inference_not_enabled") {
    return unavailable("this account has no Rome credits", CONNECT_REMEDY);
  }
  if (status === 401 || status === 403) {
    return unavailable("Rome Cloud did not accept this Rome's sign-in", SIGN_IN_REMEDY);
  }
  // 404 and 405 come from a Rome Cloud that does not serve images yet.
  if (status === 404 || status === 405 || code === "inference_not_configured") {
    return unavailable("Rome Cloud does not offer image generation right now", CONNECT_REMEDY);
  }
  return {
    status: "failed",
    message: message ?? `Rome Cloud could not generate the image (status ${status}).`,
  } as const;
}

/**
 * Image generation charged to Rome credits. Whether the account can pay is
 * Rome Cloud's answer on each request, never a balance this instance remembers,
 * so a new grant or a used-up balance takes effect on the next image.
 */
export function createRomeCreditsImageProvider(
  deps: RomeCreditsImageProviderDeps,
): ImageGenerationProvider {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  return {
    ...ROME_CREDITS_IMAGE_PROVIDER,

    async availability(): Promise<ImageProviderAvailability> {
      if (deps.caller()) return { available: true };
      return {
        available: false,
        reason: "this Rome is not signed in to Rome Cloud",
        remedy: SIGN_IN_REMEDY,
      };
    },

    async generate(request: ImageGenerationRequest): Promise<ImageProviderGenerateResult> {
      const caller = deps.caller();
      if (!caller) {
        return unavailable("this Rome is not signed in to Rome Cloud", SIGN_IN_REMEDY);
      }
      const token = await caller.bearer();
      if (!token) return unavailable("Rome Cloud cannot be reached right now", "Retry shortly.");

      const images = await readInputImages(request.inputImagePaths ?? []);
      if ("error" in images) return { status: "failed", message: images.error };

      let response: Response;
      try {
        response = await fetchImpl(new URL("/v1/inference/images", caller.origin), {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt: request.prompt,
            ...(images.length > 0 ? { images } : {}),
          }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        log.warn("Rome Cloud image request failed", { error: detail });
        return { status: "failed", message: `Rome Cloud could not be reached: ${detail}` };
      }

      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!response.ok) {
        const error = body?.error as Record<string, unknown> | undefined;
        const code = isText(error?.code) ? error.code : null;
        log.warn("Rome Cloud refused an image", { status: response.status, code });
        return refusal(response.status, code, isText(error?.message) ? error.message : null);
      }
      if (!isText(body?.data)) {
        return { status: "failed", message: "Rome Cloud answered without an image." };
      }
      return {
        status: "ok",
        image: {
          data: body.data,
          mimeType: isText(body.mimeType) ? body.mimeType : "image/png",
          ...(isText(body.revisedPrompt) ? { revisedPrompt: body.revisedPrompt } : {}),
        },
      };
    },
  };
}
