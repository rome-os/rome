import { Effect } from "effect";
import { z } from "zod";
import { defineTool, toolData, toolError } from "../../built-in-tool.js";
import { CredentialRejected, ProviderOperationError } from "../../errors.js";
import { NotSent } from "../../http-call.js";
import { NoAnswer } from "../../service-adapter.js";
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
  /** Fails once the account is closed, which ends a request that only reads. One
   *  that writes goes on, so that a renewal never leaves a write half done. */
  closed: Effect.Effect<never, NoAnswer>;
}

interface Done {
  done: string;
  next: string;
}

/** Asks Feishu for `endpoint` and checks the part of the answer that `schema`
 *  names. `documentRead` reads Feishu's codes as they are for a document's text.
 *  `did` says what a write did, and how to go on when the next step of the same
 *  call is not done. */
export type RequestData = <S extends z.ZodType>(
  endpoint: Endpoint,
  schema: S,
  options?: { documentRead?: boolean; did?: (data: z.output<S>) => Done },
) => Effect.Effect<z.output<S>, FeishuCallError>;
export const failed = (...failure: ConstructorParameters<typeof ProviderOperationError>) =>
  Effect.fail(new ProviderOperationError(...failure));
export const token = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const documentId = z
  .string()
  .regex(/^[a-zA-Z0-9]{1,128}$/)
  .describe(
    "The part of the document's link after /docx/. For a /wiki/ link, the objToken of its Wiki node.",
  );
export const text = z.string().optional();
export const number = z.number().optional();

export function pagination(max: number) {
  return {
    pageSize: z.int().min(1).max(max).optional(),
    pageToken: z
      .string()
      .max(4000)
      .optional()
      .describe("The pageToken of the answer before, for the next page."),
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
    "The Feishu app lacks a permission this needs. scopes.list tells which it has. The person adds the missing one in the Feishu developer console and publishes the app.",
  provider_resource_denied:
    "The Feishu app may not open this. The person shares the item with the app in Feishu, or adds the app to the chat.",
  provider_not_found: "Feishu has no such item. Check the id or token.",
  provider_response_too_large:
    "Feishu's answer is too large to read. Where the tool takes a range or a pageSize, ask for less.",
  provider_response_invalid:
    "Feishu's answer did not have the expected form. Calling again will not help: tell the person.",
  provider_unavailable: "Feishu could not do this. Check the arguments, or try again later.",
};

/** A tool of the Feishu app. */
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
    name,
    description,
    annotations: { readOnlyHint: !writes },
    rome: { appAccess },
    input,
    run: Effect.fn(`feishu.${name}`)(function* (session: FeishuSession, given: z.output<S>) {
      // Only this call's fiber and the request it waits for write these. A read that
      // a write starts with does not count as `left`: losing it changed nothing.
      let left = false;
      let changed: Done | undefined;
      /** What was done, once a step may have been done too. */
      const unclear = (step: string): Done => ({
        done: changed ? `${changed.done} ${step}` : step,
        next: "Any step after it was not done. Look at what is there before you change anything more.",
      });
      const request: RequestData = Effect.fnUntraced(function* (
        endpoint,
        schema,
        { documentRead, did } = {},
      ) {
        const changes = writes && endpoint.method !== "GET";
        const asking = session
          .request(
            endpoint,
            () => {
              left ||= changes || !writes;
            },
            changes,
          )
          .pipe(Effect.mapError((error) => requestFailure(error, { left, changes, documentRead })));
        const raw = yield* changes ? asking : Effect.raceFirst(session.closed, asking);
        const answer = envelope.safeParse(raw);
        if (!answer.success)
          return yield* changes
            ? new NoAnswer({ cause: new Error("the answer does not read") })
            : failed("provider_response_invalid");
        if (answer.data.code !== 0)
          return yield* Effect.fail(responseError(answer.data, documentRead));
        const data = schema.safeParse(answer.data.data);
        if (!data.success) {
          if (changes) changed = unclear("Feishu accepted a step whose answer does not read.");
          return yield* failed("provider_response_invalid");
        }
        if (changes) changed = did?.(data.data) ?? { done: "The last step.", next: "" };
        return data.data;
      });
      const failure = ({ reason, retryable }: ProviderOperationError, why = EXPLAINED[reason]) =>
        Effect.succeed(
          toolError(changed ? `${why} Already done: ${changed.done} ${changed.next}`.trim() : why, {
            reason,
            retryable: retryable && !changed,
          }),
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
      return yield* running.pipe(
        Effect.map(toolData),
        Effect.catch((error) => {
          if (error instanceof ProviderOperationError)
            return changed && error.reason === "provider_unavailable"
              ? failure(error, "Feishu could not do the next step.")
              : failure(error);
          // Without this, nobody would learn what the first step created.
          if (error instanceof NoAnswer && changed) {
            changed = unclear("The next step got no answer, so it may have been done too.");
            return failure(
              new ProviderOperationError("provider_unavailable"),
              "Feishu did not answer.",
            );
          }
          // The account was closed during a read that a write starts with.
          if (error instanceof NoAnswer && writes && !left)
            return failure(
              new ProviderOperationError("provider_unavailable", true),
              "Nothing was changed: the connection was renewed or closed first. Call it again.",
            );
          if (error instanceof NotSent)
            return failure(
              new ProviderOperationError("provider_unavailable", true),
              `The ${changed ? "next step" : "call"} was not sent to Feishu: ${error.message}.`,
            );
          // `CredentialRejected` says that nothing was done. The next call meets the
          // refusal first, and that renews or breaks the connection.
          if (error instanceof CredentialRejected && changed)
            return failure(
              new ProviderOperationError("provider_unavailable"),
              "Feishu refused the app's sign-in.",
            );
          return Effect.fail(error);
        }),
      );
    }),
  });
}
