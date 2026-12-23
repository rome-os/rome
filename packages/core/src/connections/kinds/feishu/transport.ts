import { Effect } from "effect";
import { z } from "zod";
import { CredentialRejected, ProviderOperationError } from "../../errors.js";
import { NotSent, neverSent } from "../../http-call.js";
import { NoAnswer } from "../../service-adapter.js";
import type { FeishuAppMaterial } from "./descriptor.js";

const MAX_RESPONSE_BYTES = 256 * 1024;

export interface Endpoint {
  method: "GET" | "POST" | "DELETE";
  url: string;
  params?: Record<string, string | number | undefined>;
  data?: Record<string, unknown>;
}
/** Asks Feishu as one app, and fails with whatever the SDK threw. It calls
 *  `leaving` as the request itself leaves Rome, after any request for the app's
 *  token. Interrupted, it drops the request, unless that is a write that has
 *  left, which finishes. `changes` says that it is a write. */
export type FeishuRequest = (
  endpoint: Endpoint,
  leaving: () => void,
  changes: boolean,
) => Effect.Effect<unknown, unknown>;

/** How a request fails: the app's credential refused, Feishu's answer, a
 *  request that never left Rome, or one with no answer. */
export type FeishuCallError = CredentialRejected | ProviderOperationError | NotSent | NoAnswer;

type HttpAdapter = NonNullable<
  Parameters<typeof import("@larksuiteoapi/node-sdk").defaultHttpInstance.create>[0]
>["adapter"];

/** Where an app of `domain` is reached. */
export const addressOf = (domain: unknown) =>
  domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";

const TOKEN_PATH = "/open-apis/auth/v3/tenant_access_token/internal";

export function createFeishuRequest(
  address: string,
  { appId, appSecret }: Pick<FeishuAppMaterial, "appId" | "appSecret">,
  adapter?: HttpAdapter,
): FeishuRequest {
  let cache: import("@larksuiteoapi/node-sdk").DefaultCache | undefined;
  const send = async (
    endpoint: Endpoint,
    leaving: () => void,
    changes: boolean,
    signal: AbortSignal,
  ) => {
    const { Client, DefaultCache, defaultHttpInstance } = await import("@larksuiteoapi/node-sdk");
    // An open account owns its cache. Concurrent calls need separate cancellation scopes.
    cache ??= new DefaultCache();
    const http = defaultHttpInstance.create(adapter && { adapter });
    http.interceptors.request.use((config) => {
      const forToken = config.url?.endsWith(TOKEN_PATH);
      if (!forToken) {
        signal.throwIfAborted();
        leaving();
      }
      return {
        ...config,
        timeout: 15_000,
        maxContentLength: MAX_RESPONSE_BYTES,
        maxRedirects: 0,
        signal: changes && !forToken ? AbortSignal.timeout(15_000) : signal,
      };
    });
    http.interceptors.response.use((response) => {
      // Classify token business failures before the SDK flattens their code into text.
      const code = z.object({ code: z.number() }).safeParse(response.data);
      if (response.config.url?.endsWith(TOKEN_PATH) && code.success && code.data.code !== 0) {
        throw responseError(response.data);
      }
      return response.data;
    });
    const quiet = () => {};
    const client = new Client({
      appId,
      appSecret,
      domain: address,
      cache,
      httpInstance: http,
      logger: { error: quiet, warn: quiet, info: quiet, debug: quiet, trace: quiet },
    });
    return client.request({
      ...endpoint,
      timeout: 15_000,
      maxContentLength: MAX_RESPONSE_BYTES,
      maxRedirects: 0,
    });
  };
  return (endpoint, leaving, changes) =>
    Effect.tryPromise({
      try: (signal) => send(endpoint, leaving, changes, signal),
      catch: (error) => error,
    });
}

export function responseError(
  value: unknown,
  documentRead = false,
): CredentialRejected | ProviderOperationError {
  const parsed = z.object({ code: z.number() }).safeParse(value);
  const code = parsed.success ? parsed.data.code : undefined;
  if (
    code === 10003 ||
    code === 10014 ||
    code === 99991663 ||
    code === 99991664 ||
    (!documentRead && code === 99991665) ||
    code === 99991668 ||
    code === 99991671
  ) {
    return new CredentialRejected({ grant: "app" });
  }
  if (!documentRead && code !== undefined) {
    if ([131006, 191002, 230002, 193002, 194001, 970003, 1254302, 1254304, 1310213].includes(code))
      return new ProviderOperationError("provider_resource_denied");
    if (
      [
        131005, 191000, 193001, 970005, 1254040, 1254041, 1254042, 1254043, 1254044, 1310214,
      ].includes(code)
    ) {
      return new ProviderOperationError("provider_not_found");
    }
  }
  if (code === 99991672 || code === 99991676 || code === 99991679) {
    return new ProviderOperationError("provider_scope_required");
  }
  if (code === 1770032) return new ProviderOperationError("provider_resource_denied");
  if (code === 1770033) return new ProviderOperationError("provider_response_too_large");
  if (code === 1770002 || code === 1770003) return new ProviderOperationError("provider_not_found");
  return new ProviderOperationError("provider_unavailable", true);
}

/** What the SDK threw, as the failure it is. `left` says that the request itself
 *  had left Rome, `changes` that it writes: such a request, once out, may have
 *  been carried out unless Feishu's answer says otherwise. */
export function requestFailure(
  error: unknown,
  { left, changes, documentRead }: { left: boolean; changes: boolean; documentRead?: boolean },
): FeishuCallError {
  if (error instanceof CredentialRejected || error instanceof ProviderOperationError) return error;
  // Axios errors can contain request headers. Expose only allowlisted reasons.
  const sizeFailure = z
    .object({
      code: z.literal("ERR_BAD_RESPONSE"),
      message: z.string().regex(/^maxContentLength size of \d+ exceeded$/),
    })
    .safeParse(error);
  if (sizeFailure.success && left && changes)
    return new NoAnswer({ cause: new Error("the answer is too large") });
  if (sizeFailure.success) return new ProviderOperationError("provider_response_too_large");
  const response = z
    .object({ response: z.object({ status: z.number(), data: z.unknown() }) })
    .safeParse(error);
  if (response.success) {
    const { status } = response.data.response;
    const mapped = responseError(response.data.response.data, documentRead);
    if (mapped instanceof CredentialRejected || mapped.reason !== "provider_unavailable")
      return mapped;
    if (documentRead && status === 401) return new CredentialRejected({ grant: "app" });
    if (!documentRead) {
      if (status === 403) return new ProviderOperationError("provider_resource_denied");
      if (status === 404) return new ProviderOperationError("provider_not_found");
    }
    if (status >= 500 && left && changes)
      return new NoAnswer({ cause: new Error(`HTTP ${status}`) });
    return mapped;
  }
  const parsed = z.object({ code: z.string() }).safeParse(error);
  const code = parsed.success ? parsed.data.code : "no answer";
  const cause = new Error(code);
  const why = neverSent(error) ?? (left ? null : code);
  return why
    ? new NotSent({ message: `could not reach Feishu: ${why}`, cause })
    : new NoAnswer({ cause });
}
