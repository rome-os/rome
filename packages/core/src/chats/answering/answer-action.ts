// `core:answer_message`, the action that answers one message heard on a
// connection. Its turn runs in an action worker, through the agent session
// bridge, which gives a connection's turn its typing, its stop and its
// private text (core/agent-session-bridge.ts). The listener hands every
// message to it.
import type { ThreadContext } from "@rome-os/app-runtime";
import { z } from "zod";
import { callAction } from "../../apps/actions/call-action.js";
import type { ActionRunContext } from "../../apps/actions/engine.js";
import type { Action, ActionResult } from "../../apps/actions/types.js";
import { type AnswerDeps, type AnswerRequest, answerMessage } from "./answer.js";

export const ANSWER_MESSAGE_ACTION = "core:answer_message";

const attachmentSchema = z
  .object({
    type: z.enum(["image", "video", "audio", "document", "sticker", "location", "contact"]),
  })
  .loose();

const requestSchema = z.object({
  connectionId: z.string().min(1),
  channel: z.string().min(1),
  channelUserId: z.string(),
  threadId: z.string().min(1),
  parentThreadId: z.string().optional(),
  threadName: z.string().optional(),
  threadType: z.enum(["private", "group"]),
  displayName: z.string(),
  text: z.string().optional(),
  timestamp: z.iso.datetime({ offset: true }).optional(),
  attachments: z.array(attachmentSchema).optional(),
  messageId: z.string().min(1),
  replyTo: z
    .object({
      messageId: z.string(),
      content: z.string().optional(),
      senderName: z.string().optional(),
    })
    .optional(),
  inThread: z.string().optional(),
  addressing: z.enum(["direct", "mention", "reply", "bot_thread", "ambient"]).optional(),
  fromBot: z.boolean().optional(),
  mentionsOthers: z.boolean().optional(),
  routedAgentName: z.string().optional(),
  accountAgentName: z.string().optional(),
  recordedMessageId: z.string().optional(),
  wake: z.literal("wake").optional(),
});

// The schema and `AnswerRequest` must name the same fields and values, or a
// field is dropped on the way to the worker. Each line fails to compile when
// they drift apart.
type Wire<T> = Omit<T, "timestamp" | "attachments">;
type SchemaRequest = Wire<z.infer<typeof requestSchema>>;
const _schemaTakesEveryRequest = (request: Wire<AnswerRequest>): SchemaRequest => request;
const _everySchemaRequestIsARequest = (request: SchemaRequest): Wire<AnswerRequest> => request;
const _sameFields: [
  Exclude<keyof AnswerRequest, keyof z.infer<typeof requestSchema>>,
  Exclude<keyof z.infer<typeof requestSchema>, keyof AnswerRequest>,
] extends [never, never]
  ? true
  : false = true;
const _attachmentTypes = (
  type: NonNullable<AnswerRequest["attachments"]>[number]["type"],
): z.infer<typeof attachmentSchema>["type"] => type;

/** `request` as the action's args, which cross into a worker as JSON. */
export function answerArgs(request: AnswerRequest): Record<string, unknown> {
  const { timestamp, ...rest } = request;
  return { ...rest, ...(timestamp ? { timestamp: timestamp.toISOString() } : {}) };
}

/** The request `args` carry, or an error naming what does not fit. */
export function parseAnswerArgs(
  args: Record<string, unknown>,
): { ok: true; request: AnswerRequest } | { ok: false; error: string } {
  const parsed = requestSchema.safeParse(args);
  if (!parsed.success) {
    return { ok: false, error: `Not a message to answer: ${z.prettifyError(parsed.error)}` };
  }
  const { timestamp, attachments, ...rest } = parsed.data;
  return {
    ok: true,
    request: {
      ...rest,
      ...(timestamp ? { timestamp: new Date(timestamp) } : {}),
      ...(attachments ? { attachments: attachments as AnswerRequest["attachments"] } : {}),
    },
  };
}

/** How the run of `request`'s answer is started: as the connection's work, in
 *  the chat it was said in. A burst from more chats than there are workers
 *  waits for one rather than dropping the message. */
export function answerRunContext(request: AnswerRequest): ActionRunContext {
  const channelContext: ThreadContext = {
    connectionId: request.connectionId,
    channel: request.channel,
    threadId: request.threadId,
    parentThreadId: request.parentThreadId,
    channelUserId: request.channelUserId,
    threadName: request.threadName,
    threadType: request.threadType,
  };
  return {
    initiator: `connection:${request.connectionId}`,
    whenWorkersBusy: "queue",
    channelContext,
  };
}

/** The `core:answer_message` action over `deps`. It sends the answer with
 *  `system:send_message`, called from its own run. It has no input schema, so
 *  no agent can call it. */
export function answerMessageAction(deps: Omit<AnswerDeps, "send">): Action {
  const answerDeps: AnswerDeps = {
    ...deps,
    send: async (input) => {
      await callAction("system:send_message", input);
    },
  };
  return {
    config: {
      name: ANSWER_MESSAGE_ACTION,
      type: "system",
      description: "Answers one message said on a connection",
      complexity: "complex",
      speed: "slow",
      reliability: "high",
      sideEffects: "write",
    },
    async execute(args): Promise<ActionResult> {
      const parsed = parseAnswerArgs(args);
      if (!parsed.ok) return { status: "error", error: parsed.error };
      const outcome = await answerMessage(answerDeps, parsed.request);
      return outcome.action === "failed"
        ? { status: "error", error: outcome.error }
        : { status: "ok", data: outcome };
    },
  };
}
