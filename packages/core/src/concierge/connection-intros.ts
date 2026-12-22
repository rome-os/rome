// What Rome does once the guardian connects an account: it turns on mail alerts
// where the kind asks for that, and says one line about what the connection is
// good for. Core posts it by one rule for every connection, wherever it was
// connected from; the Concierge decides nothing about it.
// Vocabulary: docs/design/connections.md#intro.

import { v7 as uuidv7 } from "uuid";
import {
  type AutoFollow,
  type ConnectionIntro,
  type IntroWords,
  wordsIn,
} from "../connections/intro.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { createLogger } from "../logger.js";
import { type ConciergeOwner, GUARDIAN_OWNER } from "../webchat/owner.js";
import type { ConciergeFollowing } from "./service-follows.js";
import type { ConciergeService } from "./service.js";

const log = createLogger("connection-intros");

/** The setting that keeps which accounts were introduced. Its name and shape
 *  are those of the suggestion cards it kept before, so none repeats. */
const SETTING_KEY = "connectionSuggestions";

/** How long an automatic follow waits for its source to be ready. */
const READY_WAIT_MS = 2 * 60_000;
const READY_POLL_MS = 5_000;
/** How long the Concierge of the chat Connect was pressed in waits to hear what Rome posted. */
const TELL_WAIT_MS = 10_000;
/** The most introduced accounts kept; the oldest go first. */
const MAX_INTRODUCED = 500;

/** An account just connected. */
export interface ConnectedAccount {
  /** The connection kind, or a device's capability. */
  kind: string;
  /** Its name as people read it, such as "Gmail". */
  label: string;
  /** One account of the kind: `platform:accountId`, or the capability for a device. */
  accountKey: string;
  /** The connection that reaches it; none for a device's capability. */
  connectionId?: string;
  /** A device's capability, which only the guardian gets. */
  device?: boolean;
  autoFollow?: AutoFollow;
  intro?: ConnectionIntro;
  /** Who pressed Connect; the guardian when unknown. */
  owner?: ConciergeOwner;
  /** The chat Connect was pressed in, when it was pressed in one. */
  fromChat?: string;
  /** A reconnect of a connection that existed: it is not introduced again. */
  reconnected?: boolean;
}

/** What Rome posted for an account once connected. */
export type Shown = "intro" | "none";

/** One introduced account, as stored. */
interface Introduced {
  owner: ConciergeOwner;
  accountKey: string;
  connectionId?: string;
  kind: string;
  chatId: string;
  messageId: string;
  offeredAt: number;
}

export interface ConnectionIntrosDeps {
  service: Pick<
    ConciergeService,
    "ownerOfLiveChat" | "ensureChatId" | "language" | "sayAsRome" | "serviceConnected"
  >;
  /** The Concierge's following, once it runs. */
  following: () => ConciergeFollowing | null;
  settings: Pick<SettingsRepository, "get" | "set">;
  /** Whether the connection still works. */
  stillConnected: (connection: { kind: string; connectionId: string }) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  readyWaitMs?: number;
  tellWaitMs?: number;
}

const CONNECTED: IntroWords = { en: "{label} is connected.", "zh-CN": "{label} 已连接。" };

const RETIRED_CARD: IntroWords = {
  en: "This card is no longer in use. Ask me in the chat instead.",
  "zh-CN": "这张卡片已停用，直接在聊天里跟我说就行。",
};

/** Whether a widget is one of the suggestion cards Rome posted before it said a line instead. */
export const isRetiredSuggestionCard = (toolUseId: string): boolean =>
  toolUseId.startsWith("connection-suggestion:");

/** What a press on a retired suggestion card answers. */
export const retiredCardText = (language: string | null): string => wordsIn(RETIRED_CARD, language);

function introText(
  label: string,
  intro: ConnectionIntro | undefined,
  language: string | null,
): string {
  const connected = wordsIn(CONNECTED, language).replace("{label}", () => label);
  if (!intro) return connected;
  return `${connected}${language?.startsWith("zh") ? "" : " "}${wordsIn(intro, language)}`;
}

/** Introduces each newly connected account once, and turns on what its kind follows by itself. */
export class ConnectionIntros {
  readonly #deps: ConnectionIntrosDeps;
  #writes: Promise<unknown> = Promise.resolve();

  constructor(deps: ConnectionIntrosDeps) {
    this.#deps = deps;
  }

  #now() {
    return (this.#deps.now ?? Date.now)();
  }

  /** One read-change-write of the settings at a time. */
  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#writes.then(task);
    this.#writes = next.catch(() => undefined);
    return next;
  }

  async #read(): Promise<Introduced[]> {
    const value = (await this.#deps.settings.get(SETTING_KEY)) as { offers?: unknown } | null;
    return Array.isArray(value?.offers) ? (value.offers as Introduced[]) : [];
  }

  /**
   * An account was connected. Posts its line once per person and account, in
   * the Concierge chat Connect was pressed in, else the person's main chat, and
   * tells the Concierge of a chat Connect was pressed in that it is connected.
   * Never throws; a failure is logged.
   */
  async connected(account: ConnectedAccount): Promise<Shown> {
    try {
      return await this.#connected(account);
    } catch (error) {
      log.warn("connection intro failed", {
        kind: account.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      return "none";
    }
  }

  async #connected(account: ConnectedAccount): Promise<Shown> {
    const { service } = this.#deps;
    // A device's capability is the guardian's, whoever's phone reported it.
    const owner = account.device ? GUARDIAN_OWNER : (account.owner ?? GUARDIAN_OWNER);
    const fromChat =
      account.fromChat && (await service.ownerOfLiveChat(account.fromChat)) === owner
        ? account.fromChat
        : null;
    // The Concierge there goes on as soon as Rome knows what it posted, and
    // without `shown` once that takes longer, such as while a follow's source
    // gets ready, or when posting failed.
    let told = false;
    const tell = (shown?: Shown) => {
      if (!fromChat || told) return;
      told = true;
      service.serviceConnected(fromChat, account.kind, shown);
    };
    const timer = setTimeout(() => tell(), this.#deps.tellWaitMs ?? TELL_WAIT_MS);
    timer.unref?.();
    try {
      const shown = account.reconnected ? "none" : await this.#introduce(account, owner, fromChat);
      tell(shown);
      return shown;
    } catch (error) {
      tell();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async #introduce(
    account: ConnectedAccount,
    owner: ConciergeOwner,
    fromChat: string | null,
  ): Promise<Shown> {
    if (account.autoFollow) return this.#autoFollow(account, owner, fromChat);
    const { intro } = account;
    if (!intro) return "none";
    return this.#exclusive(async () => {
      const introduced = await this.#read();
      if (introduced.some((o) => o.owner === owner && o.accountKey === account.accountKey)) {
        return "none";
      }
      const chatId = fromChat ?? (await this.#deps.service.ensureChatId(owner));
      const language = await this.#deps.service.language().catch(() => null);
      const messageId = await this.#deps.service.sayAsRome(chatId, {
        type: "text",
        content: introText(account.label, intro, language),
      });
      const entry: Introduced = {
        owner,
        accountKey: account.accountKey,
        ...(account.connectionId ? { connectionId: account.connectionId } : {}),
        kind: account.kind,
        chatId,
        messageId,
        offeredAt: this.#now(),
      };
      await this.#deps.settings.set(SETTING_KEY, {
        offers: [...introduced, entry].slice(-MAX_INTRODUCED),
      });
      log.info("connection introduced", { kind: account.kind });
      return "intro";
    });
  }

  async #autoFollow(
    account: ConnectedAccount,
    owner: ConciergeOwner,
    fromChat: string | null,
  ): Promise<Shown> {
    // A refreshed grant keeps its connection id. An explicit disconnect removes
    // it, so connecting the same account again has a fresh lifecycle key.
    const { autoFollow, connectionId } = account;
    if (!connectionId || !autoFollow) return "none";
    const key = `mailAutoFollow:${owner}:${connectionId}`;
    return this.#exclusive(async () => {
      const previous = (await this.#deps.settings.get(key)) as {
        outcome?: string;
        pending?: boolean;
        chatId?: string;
        content?: string;
        messageId?: string;
      } | null;
      if (previous) {
        if (previous.pending && previous.chatId && previous.content && previous.messageId) {
          const active = await this.#deps
            .following()
            ?.isFollowing(account.kind, owner)
            .catch(() => false);
          if (previous.outcome === "enabled" && !active) {
            await this.#deps.settings.set(key, { ...previous, pending: false });
            return "none";
          }
          await this.#deps.service.sayAsRome(
            previous.chatId,
            { type: "text", content: previous.content },
            previous.messageId,
          );
          await this.#deps.settings.set(key, { ...previous, pending: false });
          return "intro";
        }
        if (previous.outcome === "preparing") {
          const active = await this.#deps
            .following()
            ?.isFollowing(account.kind, owner)
            .catch(() => false);
          const language = await this.#deps.service.language().catch(() => null);
          const chatId = fromChat ?? (await this.#deps.service.ensureChatId(owner));
          const content = active
            ? introText(account.label, autoFollow.intro, language)
            : language?.startsWith("zh")
              ? `${account.label} 已连接。邮件提醒的设置被中断了，目前没有开启。你可以让我开启。`
              : `${account.label} connected. Mail alert setup was interrupted; alerts are currently off. Ask me to enable them.`;
          const posted = {
            outcome: active ? "enabled" : "unavailable",
            pending: true,
            chatId,
            content,
            messageId: `mail-intro:${uuidv7()}`,
          };
          await this.#deps.settings.set(key, posted);
          await this.#deps.service.sayAsRome(chatId, { type: "text", content }, posted.messageId);
          await this.#deps.settings.set(key, { ...posted, pending: false });
          return "intro";
        }
        return "none";
      }
      const introduced = await this.#read();
      if (
        introduced.some(
          (o) =>
            o.owner === owner &&
            o.accountKey === account.accountKey &&
            o.connectionId === connectionId,
        )
      ) {
        // An upgrade does not turn an old, unanswered or declined offer into consent.
        await this.#deps.settings.set(key, { outcome: "legacy" });
        return "none";
      }
      const chatId = fromChat ?? (await this.#deps.service.ensureChatId(owner));
      const language = await this.#deps.service.language().catch(() => null);
      const ready = await this.#sourceReady(account.kind);
      let enabled = false;
      // Admission is durable before subscribing: a crash must not grant the same
      // connection fresh consent after its owner turned it off.
      await this.#deps.settings.set(key, { outcome: "preparing" });
      if (ready) {
        const following = this.#deps.following();
        if (following && this.#deps.stillConnected({ kind: account.kind, connectionId })) {
          try {
            await following.follow(
              {
                source: account.kind,
                kinds: autoFollow.kinds,
                delivery: { now: true, digest: true },
                chatId,
              },
              owner,
            );
            enabled = true;
          } catch (error) {
            log.warn("mail auto follow failed", {
              kind: account.kind,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      const text = enabled
        ? introText(account.label, autoFollow.intro, language)
        : introText(account.label, account.intro, language);
      const messageId = `mail-intro:${uuidv7()}`;
      const posted = {
        outcome: enabled ? "enabled" : "unavailable",
        messageId,
        chatId,
        content: text,
        pending: true,
      };
      await this.#deps.settings.set(key, posted);
      await this.#deps.service.sayAsRome(chatId, { type: "text", content: text }, messageId);
      await this.#deps.settings.set(key, { ...posted, pending: false });
      return "intro";
    });
  }

  /** Waits until `source` can be followed; false when it cannot be in time. */
  async #sourceReady(source: string): Promise<boolean> {
    const sleep = this.#deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const deadline = this.#now() + (this.#deps.readyWaitMs ?? READY_WAIT_MS);
    for (;;) {
      const following = this.#deps.following();
      const status = following ? await following.sourceStatus(source).catch(() => null) : null;
      if (status === "ready") return true;
      // A source no provider lists cannot become followable by waiting.
      if (status === "none" || this.#now() >= deadline) return false;
      await sleep(READY_POLL_MS);
    }
  }
}
