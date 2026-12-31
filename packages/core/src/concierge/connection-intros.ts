// What Rome does once the guardian connects an account: it turns on mail alerts
// for a mailbox, and says one line about a mailbox or a device's ability. Core
// posts it by one rule, wherever it was connected from; the Concierge decides
// nothing about it.
// Vocabulary: docs/design/connections.md#intro.

import type { SettingsRepository } from "../db/repositories/settings.js";
import { createLogger } from "../logger.js";
import { type ConciergeOwner, GUARDIAN_OWNER } from "../webchat/owner.js";
import { type ConnectionIntro, type IntroWords, wordsIn } from "./intro.js";
import { MAIL_FOLLOWED, MAIL_NOT_FOLLOWED } from "./mail-intro.js";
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
/** How long the guardian is likely still on the platform's page, such as
 *  picking repositories on GitHub right after signing in. Rome looks less often
 *  after it, and goes on without a platform that never answered in it. */
const REACH_SOON_MS = 10 * 60_000;
const REACH_LATER_POLL_MS = 60_000;
/** How long a chat Rome told of an account still counts as told, for a client
 *  that sees the same account connect a little later. */
const TOLD_MS = 60_000;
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
  /** Its mail can be read, so Rome follows its new mail by itself and says whether that worked. */
  mail?: boolean;
  /** What Rome says of one that keeps no mail. */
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
  /** Whether Rome still has the connection, working or not. */
  stillConnected: (connection: { kind: string; connectionId: string }) => boolean;
  /** The kind whose account reaches nothing until the guardian finishes on its
   *  platform, as Rome's GitHub App with no repository picked. `isNothing`
   *  answers null while the platform has not said. */
  reach?: { kind: string; isNothing: (connectionId: string) => Promise<boolean | null> };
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

function introText(label: string, intro: ConnectionIntro, language: string | null): string {
  const connected = wordsIn(CONNECTED, language).replace("{label}", () => label);
  return `${connected}${language?.startsWith("zh") ? "" : " "}${wordsIn(intro, language)}`;
}

/** Introduces each newly connected account once, and follows the new mail of a mailbox. */
export class ConnectionIntros {
  readonly #deps: ConnectionIntrosDeps;
  #writes: Promise<unknown> = Promise.resolve();
  /** The chats Rome itself tells of a kind it waits for: the connections it
   *  waits for now, and until when one that is done counts. */
  readonly #telling = new Map<string, { waits: Set<string>; until: number }>();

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
    const liveChat = async () =>
      account.fromChat && (await service.ownerOfLiveChat(account.fromChat)) === owner
        ? account.fromChat
        : null;
    if (!(await this.#reaches(account, await liveChat()))) return "none";
    // The wait can take long: the chat may be gone since.
    const fromChat = await liveChat();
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

  /** Whether Rome itself tells `chatId` of `kind` after a wait, or just did, so
   *  a client that saw it connect has nothing to tell. */
  tells(chatId: string, kind: string): boolean {
    const telling = this.#telling.get(`${chatId} ${kind}`);
    if (!telling) return false;
    const { stillConnected } = this.#deps;
    return (
      this.#now() < telling.until ||
      [...telling.waits].some((connectionId) => stillConnected({ kind, connectionId }))
    );
  }

  /**
   * Waits until the account reaches something. False once it is disconnected,
   * or while another wait for it runs: there is nothing to say then. A
   * platform that never answered does not hold the account back. `fromChat` is
   * the chat Rome tells then.
   */
  async #reaches(account: ConnectedAccount, fromChat: string | null): Promise<boolean> {
    const { reach, stillConnected } = this.#deps;
    const { kind, connectionId } = account;
    if (!connectionId || kind !== reach?.kind) return true;
    for (const [key, { waits, until }] of this.#telling)
      if (waits.size === 0 && this.#now() >= until) this.#telling.delete(key);
    const key = `${fromChat} ${kind}`;
    const telling = this.#telling.get(key) ?? { waits: new Set(), until: 0 };
    // The first wait introduces the account; a later sign-in to it adds nothing.
    if (telling.waits.has(connectionId)) return false;
    telling.waits.add(connectionId);
    this.#telling.set(key, telling);
    const soon = this.#now() + REACH_SOON_MS;
    let answered = false;
    let reached = false;
    try {
      for (;;) {
        const nothing = await reach.isNothing(connectionId).catch(() => null);
        if (!stillConnected({ kind, connectionId })) return false;
        answered ||= nothing !== null;
        const late = this.#now() >= soon;
        reached = nothing === false || (late && !answered);
        if (reached) return true;
        await this.#sleep(late ? REACH_LATER_POLL_MS : READY_POLL_MS);
      }
    } finally {
      telling.waits.delete(connectionId);
      if (reached) telling.until = this.#now() + TOLD_MS;
    }
  }

  #sleep(ms: number): Promise<void> {
    return this.#deps.sleep?.(ms) ?? new Promise((resolve) => setTimeout(resolve, ms));
  }

  async #introduce(
    account: ConnectedAccount,
    owner: ConciergeOwner,
    fromChat: string | null,
  ): Promise<Shown> {
    if (account.mail) return this.#followMail(account, owner, fromChat);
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

  /** Follows the new mail of a mailbox, then says whether that worked. */
  async #followMail(
    { kind, label, connectionId }: ConnectedAccount,
    owner: ConciergeOwner,
    fromChat: string | null,
  ): Promise<Shown> {
    if (!connectionId) return "none";
    const { service, stillConnected } = this.#deps;
    const chatId = fromChat ?? (await service.ensureChatId(owner));
    const connected = () => stillConnected({ kind, connectionId });
    const target = await this.#mailboxReady(kind, connectionId);
    const ready = target !== null;
    const enabled = ready && connected() && (await this.#follow(kind, target, chatId, owner));
    const language = await service.language().catch(() => null);
    // Disconnected meanwhile: there is nothing to say.
    if (!connected()) return "none";
    const words = enabled ? MAIL_FOLLOWED : MAIL_NOT_FOLLOWED;
    await service.sayAsRome(chatId, { type: "text", content: introText(label, words, language) });
    log.info("mail auto follow settled", { kind, ready, enabled });
    return "intro";
  }

  /** Follows the mailbox at `target` for `owner`; false when it did not turn on. */
  async #follow(
    source: string,
    target: string,
    chatId: string,
    owner: ConciergeOwner,
  ): Promise<boolean> {
    try {
      const following = this.#deps.following();
      if (!following) return false;
      // Also over the chat and delivery of one that was connected before: Rome says next, in this
      // chat, that alerts are on.
      await following.follow(
        {
          source,
          target,
          kinds: { new_mail: true },
          delivery: { now: true, digest: true },
          chatId,
        },
        owner,
      );
      return true;
    } catch (error) {
      log.warn("mail auto follow failed", {
        kind: source,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** Waits until the mailbox can be followed, and answers its address; null when it cannot be in time. */
  async #mailboxReady(source: string, connectionId: string): Promise<string | null> {
    const deadline = this.#now() + (this.#deps.readyWaitMs ?? READY_WAIT_MS);
    for (;;) {
      const following = this.#deps.following();
      const now = await following?.sourceStatus(source, connectionId).catch(() => null);
      if (now?.status === "ready") return now.target;
      // A provider that failed to answer lists no source, so "none" can pass too.
      if (this.#now() >= deadline) return null;
      await this.#sleep(READY_POLL_MS);
    }
  }
}
