import { Effect } from "effect";
import { z } from "zod";
import { defineTool, toolData, toolError } from "../../built-in-tool.js";
import { CredentialRejected, ProviderOperationError } from "../../errors.js";
import { NotSent } from "../../http-call.js";
import { NoAnswer } from "../../service.js";
import type { OperationDescriptor } from "../../types.js";
import {
  type Endpoint,
  type FeishuCallError,
  type FeishuRequest,
  requestFailure,
  responseError,
} from "./transport.js";

/** An open Feishu account, as its tools use it. */
export interface FeishuSession {
  request: FeishuRequest;
  /** Fails once the account is closed, which ends the reads still running. A
   *  write goes on, so that a renewed credential never leaves one half done. */
  closed: Effect.Effect<never, NoAnswer>;
}

/** Asks Feishu for `endpoint` and checks the part of the answer that `schema`
 *  names. `documentRead` reads Feishu's codes as they are for a document's text. */
export type RequestData = <S extends z.ZodType>(
  endpoint: Endpoint,
  schema: S,
  documentRead?: boolean,
) => Effect.Effect<z.output<S>, FeishuCallError>;
export const failed = (...failure: ConstructorParameters<typeof ProviderOperationError>) =>
  Effect.fail(new ProviderOperationError(...failure));
export const token = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const documentId = z.string().regex(/^[a-zA-Z0-9]{1,128}$/);
export const text = z.string().optional();
export const number = z.number().optional();

export function pagination(max: number) {
  return {
    pageSize: z.int().min(1).max(max).optional(),
    pageToken: z.string().max(4000).optional(),
  };
}

export function pageParams(input: { pageSize?: number; pageToken?: string }) {
  return { page_size: input.pageSize, page_token: input.pageToken };
}

export function pageOf<S extends z.ZodType>(item: S) {
  return z
    .object({ items: z.array(item), has_more: z.boolean(), page_token: text })
    .transform((page) => ({
      items: page.items,
      hasMore: page.has_more,
      pageToken: page.page_token,
    }));
}

/** How long an operation may take, every request it makes included. */
const OPERATION_TIMEOUT_MS = 15_000;

const envelope = z.object({ code: z.number(), data: z.unknown().optional() });

const EXPLAINED: Record<ProviderOperationError["reason"], string> = {
  provider_scope_required:
    "The Feishu app lacks a permission this needs. Add it in the Feishu developer console and publish the app.",
  provider_resource_denied:
    "The Feishu app may not open this item. Share the item with the app in Feishu.",
  provider_not_found: "Feishu has no such item.",
  provider_response_too_large: "Feishu's answer is too large to read. Ask for less.",
  provider_response_invalid: "Feishu's answer did not have the expected form.",
  provider_unavailable: "Feishu could not do this now. Try again later.",
};

/** A tool of the Feishu app. Its name is the operation apps call. */
export function operation<S extends z.ZodType>(
  name: string,
  description: string,
  input: S,
  run: (input: z.output<S>, request: RequestData) => Effect.fn.Return<unknown, FeishuCallError>,
  access: Partial<NonNullable<OperationDescriptor["appAccess"]>> = {},
) {
  const appAccess = { sideEffects: "read-only" as const, ...access };
  const writes = appAccess.sideEffects === "write";
  return defineTool({
    name: `feishu.${name}`,
    description,
    annotations: { readOnlyHint: !writes },
    rome: { appAccess },
    input,
    run: Effect.fn(`feishu.${name}`)(function* (session: FeishuSession, given: z.output<S>) {
      // Only this call's fiber and the request it waits for write these.
      let left = false;
      let changed = false;
      const request: RequestData = Effect.fnUntraced(function* (endpoint, schema, documentRead) {
        const changes = writes && endpoint.method !== "GET";
        const raw = yield* session
          .request(endpoint, () => {
            left = true;
          })
          .pipe(Effect.mapError((error) => requestFailure(error, { left, changes, documentRead })));
        const answer = envelope.safeParse(raw);
        if (!answer.success)
          return yield* changes
            ? new NoAnswer({ cause: new Error("the answer does not read") })
            : failed("provider_response_invalid");
        if (answer.data.code !== 0)
          return yield* Effect.fail(responseError(answer.data, documentRead));
        if (changes) changed = true;
        const data = schema.safeParse(answer.data.data);
        if (!data.success) return yield* failed("provider_response_invalid");
        return data.data;
      });
      const failure = ({ reason, retryable }: ProviderOperationError, why = EXPLAINED[reason]) =>
        Effect.succeed(
          toolError(
            changed ? `${why} An earlier step was already done: check before retrying.` : why,
            { reason, retryable: retryable && !changed },
          ),
        );
      const running = Effect.gen(() => run(given, request)).pipe(
        Effect.timeoutOrElse({
          duration: OPERATION_TIMEOUT_MS,
          orElse: () => {
            const cause = new Error(`no answer within ${OPERATION_TIMEOUT_MS} ms`);
            return Effect.fail(
              left ? new NoAnswer({ cause }) : new NotSent({ message: cause.message, cause }),
            );
          },
        }),
      );
      return yield* (writes ? running : Effect.raceFirst(session.closed, running)).pipe(
        Effect.map(toolData),
        Effect.catch((error) => {
          if (error instanceof ProviderOperationError) return failure(error);
          if (error instanceof NotSent)
            return failure(
              new ProviderOperationError("provider_unavailable", true),
              `The ${changed ? "next step" : "call"} was not sent to Feishu: ${error.message}.`,
            );
          // A refused sign-in means that nothing ran, which is no longer true. The
          // next call meets the refusal again and starts the renewal.
          if (changed && error instanceof CredentialRejected)
            return Effect.fail(
              new NoAnswer({ cause: new Error("sign-in refused after an earlier step") }),
            );
          return Effect.fail(error);
        }),
      );
    }),
  });
}
