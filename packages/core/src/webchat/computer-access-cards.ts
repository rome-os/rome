import {
  type ComputerAccessPart,
  computerAccessPartSchema,
  isComputerAccessPending,
} from "@rome/api-types/chat";
import type { ConsentWatchParams } from "../agent/index.js";
import { createLogger } from "../logger.js";
import type { ChatsWebChatRepository } from "./chats-webchat-repository.js";

const log = createLogger("computer-access-cards");
type Request = Pick<ComputerAccessPart, "deviceId" | "requestId">;
type BrokerReply = { ok: true; result: unknown } | { ok: false; code: string; message: string };
type CardMessage = { id: string; content: string };
const partPrefix = { type: "computer_access" } as const;
const maxTrackedWaits = 1_024;

function cardKey(chatId: string, { deviceId, requestId }: Request): string {
  return JSON.stringify([chatId, deviceId, requestId]);
}

function readCard(message: CardMessage | null): ComputerAccessPart | undefined {
  if (!message) return;
  try {
    const parts = JSON.parse(message.content);
    if (Array.isArray(parts) && parts.length === 1)
      return computerAccessPartSchema.safeParse(parts[0]).data;
  } catch {
    return;
  }
}

function hostPart(request: Request, result: unknown): ComputerAccessPart {
  const part = computerAccessPartSchema.parse({
    deviceId: request.deviceId,
    ...(result as object),
    ...partPrefix,
  });
  if (
    part.requestId !== request.requestId ||
    part.deviceId !== request.deviceId ||
    part.status === "deadline_passed" ||
    (part.status !== "not_found" && part.revision === undefined)
  ) {
    throw new Error("Invalid computer.status response");
  }
  return part;
}

export function createComputerAccessCards(
  messages: Pick<
    ChatsWebChatRepository,
    "findComputerAccessCard" | "getReplyTarget" | "getSession" | "writeComputerAccessCard"
  >,
  broker: {
    cardEligible(chatId: string, ref: ConsentWatchParams, routineId?: string): boolean;
    status(ref: ConsentWatchParams, allowed?: () => boolean): Promise<BrokerReply>;
    cancel(chatId: string, ref: ConsentWatchParams): Promise<BrokerReply>;
  },
) {
  const queues = new Map<string, Promise<unknown>>();
  const latestWaits = new Map<string, string>();
  const expiryTimers = new Map<string, NodeJS.Timeout>();

  // A request's lookup and write are serialized, including across a re-arm and a cancel.
  function serialize<T>(key: string, run: () => Promise<T>): Promise<T> {
    const queued = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
    queues.set(key, queued);
    return queued.finally(() => {
      if (queues.get(key) === queued) queues.delete(key);
    });
  }

  const find = (chatId: string, { deviceId, requestId }: Request) =>
    messages.findComputerAccessCard(chatId, deviceId, requestId);

  async function readStatus(
    { deviceId, requestId, scopeId }: ConsentWatchParams,
    allowed?: () => boolean,
  ): Promise<ComputerAccessPart> {
    const response = await broker.status({ deviceId, scopeId, requestId }, allowed);
    if (!response.ok) throw new Error(`${response.code}: ${response.message}`);
    return hostPart({ deviceId, requestId }, response.result);
  }

  async function readActivationStatus(
    chatId: string,
    watch: ConsentWatchParams,
    isActive: () => boolean,
  ): Promise<ComputerAccessPart | undefined> {
    for (let attempt = 1; isActive(); attempt++) {
      const card = readCard(await find(chatId, watch));
      if (!isActive()) return;
      if (
        card &&
        card.status !== "deadline_passed" &&
        (card.revision ?? -1) >= (watch.afterRevision ?? -1)
      )
        return;
      try {
        return await readStatus(watch, isActive);
      } catch (error) {
        if (!isActive()) return;
        if (attempt === 5) {
          log.warn("could not read computer status for the access card", {
            chatId,
            deviceId: watch.deviceId,
            requestId: watch.requestId,
            error: String(error),
          });
          return;
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref());
    }
  }

  function upsert(
    chatId: string,
    part: ComputerAccessPart,
    row: CardMessage | null,
    eligible: () => boolean,
  ) {
    const previous = readCard(row);
    const deadline = part.status === "deadline_passed";
    const revision = deadline ? previous?.revision : (part.revision ?? previous?.revision);
    if (previous) {
      if (!deadline && (revision ?? -1) < (previous.revision ?? -1)) return;
      if (
        previous.status !== "deadline_passed" &&
        !isComputerAccessPending(previous.status) &&
        (isComputerAccessPending(part.status) || part.revision === undefined || deadline)
      )
        return;
    }
    const next = { ...part, revision };
    if (row?.content === JSON.stringify([next])) return;
    return messages.writeComputerAccessCard(
      chatId,
      next,
      row?.id,
      () => eligible() || (row !== null && part.status === "not_found"),
    );
  }

  return {
    async observe(
      chatId: string,
      waitId: string,
      watch: ConsentWatchParams,
      payload?: Record<string, unknown>,
      isActive = () => true,
    ) {
      const chat = await messages.getSession(chatId);
      if (chat?.type !== "webchat" || (watch.scopeId && watch.scopeId !== `chat:${chat.chatId}`))
        return;
      const { deviceId, requestId } = watch;
      const request = { deviceId, requestId };
      const key = cardKey(chatId, request);
      const superseded = () => {
        const latestWait = latestWaits.get(key);
        return latestWait !== undefined && latestWait !== waitId;
      };
      if (!payload) {
        latestWaits.delete(key);
        latestWaits.set(key, waitId);
        // A wait can end without a terminal host status, for example when its chat is deleted.
        if (latestWaits.size > maxTrackedWaits) {
          const oldest = latestWaits.keys().next();
          if (!oldest.done) latestWaits.delete(oldest.value);
        }
      }
      const eligible = () => broker.cardEligible(chatId, watch, waitId);
      const part: ComputerAccessPart | undefined =
        payload?.deadlinePassed === true
          ? { ...partPrefix, ...request, status: "deadline_passed" }
          : payload
            ? hostPart(request, payload)
            : await readActivationStatus(chatId, watch, () => isActive() && eligible());
      if (!part) return;
      await serialize(key, async () => {
        const row = await find(chatId, request);
        if (
          (!eligible() && (row === null || part.status !== "not_found")) ||
          (part.status === "deadline_passed" && superseded())
        )
          return;
        if (payload || isActive()) upsert(chatId, part, row, eligible);

        const expiresInMs = payload?.expiresInMs;
        if (
          typeof expiresInMs !== "number" ||
          !isComputerAccessPending(part.status) ||
          superseded()
        )
          return;
        clearTimeout(expiryTimers.get(key));
        // A fired wait stops polling, so refresh once after the Mac's expiry.
        const timer = setTimeout(() => {
          expiryTimers.delete(key);
          void serialize(key, async () => {
            if (superseded() || !eligible()) return;
            const status = await readStatus(watch, eligible);
            const current = await find(chatId, request);
            if (current) upsert(chatId, status, current, eligible);
          }).catch((error: unknown) => {
            log.warn("could not refresh computer access card after expiry", {
              chatId,
              deviceId,
              requestId,
              error: String(error),
            });
          });
        }, expiresInMs + 1_000).unref();
        expiryTimers.set(key, timer);
      });
    },

    async cancel(chatId: string, messageId: string): Promise<204 | 404 | 409 | 502> {
      const message = await messages.getReplyTarget(chatId, messageId);
      const request = message?.role === "assistant" ? readCard(message) : undefined;
      if (!request) return 404;
      if (!isComputerAccessPending(request.status)) return 409;

      return serialize(cardKey(chatId, request), async () => {
        const row = await find(chatId, request);
        const card = readCard(row);
        if (!row || row.id !== messageId || !card) return 404;
        if (!isComputerAccessPending(card.status)) return 409;
        try {
          const chat = await messages.getSession(chatId);
          if (chat?.type !== "webchat" || !chat.chatId) return 404;
          const ref = {
            deviceId: card.deviceId,
            requestId: card.requestId,
            scopeId: `chat:${chat.chatId}`,
          };
          const before = await readStatus(ref);
          if (!isComputerAccessPending(before.status)) {
            upsert(chatId, before, row, () => broker.cardEligible(chatId, ref));
            return 409;
          }
          if ((before.revision ?? -1) < (card.revision ?? -1)) return 409;
          const cancelled = await broker.cancel(chatId, ref);
          if (!cancelled.ok) throw new Error(`${cancelled.code}: ${cancelled.message}`);
          const after = await readStatus(ref);
          const written = upsert(chatId, after, row, () => broker.cardEligible(chatId, ref));
          return written && after.status === "cancelled" ? 204 : 409;
        } catch (error) {
          log.warn("could not cancel computer access", { messageId, error: String(error) });
          return 502;
        }
      });
    },
  };
}
