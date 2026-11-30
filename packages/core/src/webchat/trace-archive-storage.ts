import { traceArchiveSessionKey } from "./trace-archive-paths.js";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { z } from "zod";
import type { ArchiveFile } from "./trace-archive-worker.js";

const uploadResponse = z.object({
  url: z.url(),
  method: z.literal("PUT"),
  headers: z.record(z.string(), z.string()),
  objectKey: z.string().min(1),
  expiresAt: z.string(),
});

export class TraceArchiveStorage {
  private notHosted = false;
  private abort = new AbortController();

  stop() {
    this.abort.abort();
  }
  constructor(
    private readonly options: {
      fetch?: typeof fetch;
      /** Whether Rome Cloud knows this instance. An unlinked Rome keeps archives local. */
      linked: () => boolean;
      /** The bearer for a Rome Cloud call: a signer token, or the legacy instance token. */
      bearer: () => Promise<string | null>;
      origin?: () => string | null;
    },
  ) {}

  /** False once this Rome is known to keep archives local. */
  mayUpload(): boolean {
    return this.options.linked() && !this.notHosted;
  }

  private async request(route: string, body: unknown): Promise<Response | null> {
    if (!this.mayUpload()) return null;
    // A linked Rome without a bearer has a signer it cannot reach right now: retry.
    const token = await this.options.bearer();
    if (!token) throw new Error("Trace archive Cloud credential unavailable");
    const origin = this.options.origin?.() ?? null;
    if (!origin) throw new Error("Trace archive Cloud origin unavailable");
    const response = await (this.options.fetch ?? fetch)(
      new URL(`/api/instance/trace-archives${route}`, origin),
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]),
        redirect: "error",
      },
    );
    if (
      response.status === 403 &&
      (
        await response
          .clone()
          .json()
          .catch(() => null)
      )?.error === "not_hosted"
    ) {
      this.notHosted = true;
      return null;
    }
    if (!response.ok) throw new Error(`Trace archive Cloud request failed (${response.status})`);
    return response;
  }

  /** Returns null only for local instances, never for a transient Cloud failure. */
  async store(file: string, data: ArchiveFile): Promise<string | null> {
    const response = await this.request("/upload-url", {
      sessionId: traceArchiveSessionKey(data.manifest.sessionId),
      archiveId: data.manifest.archiveId,
      bytes: data.bytes,
      md5: data.md5,
    });
    if (!response) return null;
    const upload = uploadResponse.parse(await response.json());
    const stream = createReadStream(file);
    try {
      const put = await (this.options.fetch ?? fetch)(upload.url, {
        method: upload.method,
        headers: upload.headers,
        body: Readable.toWeb(stream) as ReadableStream<Uint8Array>,
        duplex: "half",
        redirect: "error",
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(15 * 60_000)]),
      } as RequestInit);
      if (!put.ok) throw new Error(`Trace archive PUT failed (${put.status})`);
      await put.body?.cancel();
    } finally {
      stream.destroy();
    }
    return `s3:${upload.objectKey}`;
  }
}
