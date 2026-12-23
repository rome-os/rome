import { Deferred, Effect } from "effect";
import { z } from "zod";
import { ProviderOperationError } from "../../errors.js";
import type { Actor } from "../../types.js";
import type { FeishuAppMaterial } from "./descriptor.js";
import { documentOperations, FEISHU_DOCUMENT_READ } from "./documents.js";
import { dataOperations, scopesList } from "./data-operations.js";
import { calendarOperations, messagesList } from "./calendar-im.js";
import { failed, type RequestData } from "./operation.js";
import {
  createFeishuRequest,
  requestFailure,
  responseError,
  type FeishuCallError,
  type FeishuDocumentRequest,
  type FeishuRequest,
} from "./transport.js";

const operations = [
  scopesList,
  ...documentOperations,
  ...dataOperations,
  ...calendarOperations,
  messagesList,
];
export const FEISHU_OPERATIONS = operations.map((operation) => operation.descriptor);
const envelope = z.object({ code: z.number(), data: z.unknown().optional() });
const documentEnvelope = z.object({
  code: z.number(),
  data: z.object({ content: z.string() }).optional(),
});

/** How long an operation may take, every request it makes included. */
const OPERATION_TIMEOUT_MS = 15_000;

export function createFeishuActor(
  material: FeishuAppMaterial,
  documentRequest?: FeishuDocumentRequest,
  request: FeishuRequest = createFeishuRequest(),
): Actor {
  /** Fails once the grant ends, which ends every call still running. */
  const ended = Deferred.makeUnsafe<never, FeishuCallError>();
  return {
    operations: () => FEISHU_OPERATIONS,
    close: Effect.asVoid(
      Deferred.fail(ended, new ProviderOperationError("provider_unavailable", true)),
    ),
    invoke: Effect.fnUntraced(function* (call) {
      const op = operations.find(({ descriptor }) => descriptor.name === call.operation);
      if (!op) return yield* Effect.fail(new Error("operation_not_found"));
      const documentRead = call.operation === FEISHU_DOCUMENT_READ;
      const requestData: RequestData = Effect.fnUntraced(function* (endpoint, schema) {
        const raw = yield* (
          documentRead && documentRequest
            ? documentRequest(material, (call.input as { documentId: string }).documentId)
            : request(material, endpoint)
        ).pipe(Effect.mapError((error) => requestFailure(error, documentRead)));
        const parsed = (documentRead ? documentEnvelope : envelope).safeParse(raw);
        if (!parsed.success) return yield* failed("provider_response_invalid");
        if (parsed.data.code !== 0)
          return yield* Effect.fail(responseError(parsed.data, documentRead));
        const result = schema.safeParse(parsed.data.data);
        if (!result.success) return yield* failed("provider_response_invalid");
        return result.data;
      });
      return yield* op.invoke(call.input, requestData).pipe(
        Effect.timeoutOrElse({
          duration: OPERATION_TIMEOUT_MS,
          orElse: () => failed("provider_unavailable", true),
        }),
        // First, so a call made after the grant ended asks Feishu nothing.
        (running) => Effect.raceFirst(Deferred.await(ended), running),
      );
    }),
  };
}
