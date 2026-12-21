// What Rome does once the guardian connects an account: the one thing the
// connection suggests turning on, as a card in the Concierge chat, or the
// things they can say now, as a message of its own. Core posts them by one
// rule for every connection, wherever it was connected from; the Concierge
// decides nothing about them. A press on the card turns the suggestion on
// without the model: a follow, or a scheduled task.
// Vocabulary: docs/design/connections.md#suggestion.

import type { WidgetUiIcon } from "@rome-os/app-runtime";
import { WIDGET_UI_ICONS } from "@rome-os/app-runtime";
import {
  type ConnectionIntro,
  type ConnectionSuggestion,
  type FollowDelivery,
  SUGGESTION_EVENTS,
  type SuggestionCardView,
  type SuggestionText,
  suggestionCardUi,
  wordsIn,
} from "@rome/api-types/connection-suggestions";
import { v7 as uuidv7 } from "uuid";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { createLogger } from "../logger.js";
import type { WebChatRepository } from "../webchat/repository.js";
import { type ConciergeOwner, GUARDIAN_OWNER } from "../webchat/owner.js";
import type { ConciergeFollowing } from "./following.js";
import type { ConciergeService } from "./service.js";

const log = createLogger("connection-suggestions");

/** The setting that keeps every offer, so each account gets one. */
export const CONNECTION_SUGGESTIONS_SETTING_KEY = "connectionSuggestions";
export { SUGGESTION_EVENTS };
/** A suggestion card's tool-use id starts with this; the offer's id follows. */
export const SUGGESTION_CARD_PREFIX = "connection-suggestion:";

/** How long a follow suggestion waits for its source to be ready. */
const READY_WAIT_MS = 2 * 60_000;
const READY_POLL_MS = 5_000;
/** How long the Concierge of the chat Connect was pressed in waits to hear what Rome posted. */
const TELL_WAIT_MS = 10_000;
/** The most offers kept; the oldest go first. */
const MAX_OFFERS = 500;

/** An account just connected, as the suggestion reads it. */
export interface ConnectedAccount {
  /** The connection kind, or a device's capability. */
  kind: string;
  /** Its name as people read it, such as "Gmail". */
  label: string;
  /** One account of the kind: `platform:accountId`, or the capability for a device. */
  accountKey: string;
  /** The connection that reaches it; none for a device's capability. */
  connectionId?: string;
  /** The account as people read it, such as a bot's handle, for `{handle}`. */
  account?: string;
  /** A device's capability, which only the guardian gets. */
  device?: boolean;
  /** The icon the card's title shows, by a name every reader draws. */
  icon?: string;
  suggestion?: ConnectionSuggestion;
  intro?: ConnectionIntro;
  /** Who pressed Connect; the guardian when unknown. */
  owner?: ConciergeOwner;
  /** The chat Connect was pressed in, when it was pressed in one. */
  fromChat?: string;
  /** A reconnect of a connection that existed: it offers nothing again. */
  reconnected?: boolean;
}

/** What an account was shown once connected. */
export type Shown = "card" | "intro" | "none";

/** One offer, as stored. */
export interface StoredOffer {
  id: string;
  owner: ConciergeOwner;
  accountKey: string;
  /** The connection it was offered for: a press on it acts only while that one works. */
  connectionId?: string;
  kind: string;
  label: string;
  shown: Exclude<Shown, "none">;
  chatId: string;
  messageId: string;
  offeredAt: number;
  outcome: "open" | "accepted" | "skipped" | "told";
  /** What the card was drawn from, kept so a press acts on what it showed. */
  suggestion?: ConnectionSuggestion;
  intro?: ConnectionIntro;
  account?: string;
  icon?: string;
  /** The deliveries picked when it was turned on. */
  picked?: FollowDelivery[];
}

export interface ConnectionSuggestionsDeps {
  service: Pick<
    ConciergeService,
    | "ownerOfLiveChat"
    | "ensureChatId"
    | "language"
    | "sayAsRome"
    | "serviceConnected"
    | "runSystemTurn"
    | "startScheduledTask"
  >;
  /** The Concierge's following, once it runs. */
  following: () => ConciergeFollowing | null;
  settings: Pick<SettingsRepository, "get" | "set">;
  webchatRepo: Pick<WebChatRepository, "updateMessageContent">;
  /** Whether what the offer was made for still works: the connection, or the device's capability. */
  stillConnected: (
    offer: Pick<StoredOffer, "owner" | "connectionId" | "accountKey" | "kind">,
  ) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  readyWaitMs?: number;
  tellWaitMs?: number;
}

/** What a press on a card comes to, for the widget route. */
export type PressOutcome = { ok: true } | { ok: false; status: 400 | 404 | 409; error: string };

/** Rome's own words on the card and in the intro, by language. */
const WORDS = {
  connected: { en: "{label} connected", "zh-CN": "{label} 已连接" },
  introHead: {
    en: "{label} is connected. You can say:",
    "zh-CN": "{label} 已连接，你可以这样跟我说：",
  },
  skip: { en: "Not now", "zh-CN": "不用了" },
  accept: { en: "Turn on", "zh-CN": "开启" },
  pickOne: { en: "Pick at least one", "zh-CN": "至少选一项" },
  accepted: { en: "Turned on: {title}", "zh-CN": "已开启：{title}" },
  skipped: {
    en: "Skipped. You can still ask me any time.",
    "zh-CN": "已跳过，之后想开随时跟我说。",
  },
  and: { en: " and ", "zh-CN": " 和 " },
} satisfies Record<string, SuggestionText>;

const fill = (text: string, values: Record<string, string>) =>
  text.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);

const quote = (text: string, language: string | null) =>
  language?.startsWith("zh") ? `「${text}」` : `"${text}"`;

const isIcon = (value: string | undefined): value is WidgetUiIcon =>
  value !== undefined && (WIDGET_UI_ICONS as readonly string[]).includes(value);

/**
 * The examples a card or an intro shows, in a language, with the account
 * filled in for `{handle}`; with no account known, the handle is left out.
 */
function examplesOf(intro: ConnectionIntro | undefined, language: string | null, account?: string) {
  const handle = account?.replace(/^@/, "");
  return (intro?.examples ?? []).map((example) => {
    const words = wordsIn(example, language);
    return handle ? fill(words, { handle }) : words.replace(/\s?@?\{handle\}/g, "");
  });
}

/** The card's plain text, for a reader that draws no card. */
function cardText(view: SuggestionCardView): string {
  return [
    view.title,
    view.note,
    ...(view.choices && !view.settled ? view.choices.map((c) => `- ${c.label}`) : []),
    ...(view.settled ? [view.settled] : []),
  ].join("\n");
}

/** Digest times as a person reads them: "09:00 and 18:00". */
function timesText(times: readonly string[], language: string | null): string {
  if (times.length <= 1) return times[0] ?? "";
  const and = wordsIn(WORDS.and, language);
  const sep = language?.startsWith("zh") ? "、" : ", ";
  return `${times.slice(0, -1).join(sep)}${and}${times.at(-1)}`;
}

/**
 * Connections' suggestions: offers each newly connected account once, and
 * turns a card's suggestion on when the guardian presses it.
 */
export class ConnectionSuggestions {
  readonly #deps: ConnectionSuggestionsDeps;
  #writes: Promise<unknown> = Promise.resolve();

  constructor(deps: ConnectionSuggestionsDeps) {
    this.#deps = deps;
  }

  #now() {
    return (this.#deps.now ?? Date.now)();
  }

  /** One read-change-write of the offers at a time. */
  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#writes.then(task);
    this.#writes = next.catch(() => undefined);
    return next;
  }

  async #read(): Promise<StoredOffer[]> {
    const value = (await this.#deps.settings.get(CONNECTION_SUGGESTIONS_SETTING_KEY)) as {
      offers?: unknown;
    } | null;
    return Array.isArray(value?.offers) ? (value.offers as StoredOffer[]) : [];
  }

  async #write(offers: StoredOffer[]): Promise<void> {
    await this.#deps.settings.set(CONNECTION_SUGGESTIONS_SETTING_KEY, {
      offers: offers.slice(-MAX_OFFERS),
    });
  }

  /**
   * An account was connected. Posts its card or its intro once per person
   * and account, in the Concierge chat Connect was pressed in, else the
   * person's main chat, and tells the Concierge of a chat Connect was pressed
   * in that it is connected. Never throws; a failure is logged.
   */
  async connected(account: ConnectedAccount): Promise<Shown> {
    try {
      return await this.#connected(account);
    } catch (error) {
      log.warn("connection suggestion failed", {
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
      const shown = account.reconnected ? "none" : await this.#offer(account, owner, fromChat);
      tell(shown);
      return shown;
    } catch (error) {
      tell();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async #offer(account: ConnectedAccount, owner: ConciergeOwner, fromChat: string | null) {
    if (!account.device && account.suggestion?.follow?.automatic) {
      return this.#autoFollow(account, owner, fromChat);
    }
    const seen = (await this.#read()).some(
      (offer) => offer.owner === owner && offer.accountKey === account.accountKey,
    );
    if (seen || (!account.suggestion && !account.intro)) return "none";
    const card = account.suggestion && (await this.#offerable(account.suggestion, account, owner));
    if (!card && !account.intro) return "none";
    const chatId = fromChat ?? (await this.#deps.service.ensureChatId(owner));
    const language = await this.#deps.service.language().catch(() => null);
    return this.#exclusive(async () => {
      const offers = await this.#read();
      // Two connects of one account at once offer it once.
      if (offers.some((o) => o.owner === owner && o.accountKey === account.accountKey)) {
        return "none" as const;
      }
      const id = uuidv7();
      const base = {
        id,
        owner,
        accountKey: account.accountKey,
        ...(account.connectionId ? { connectionId: account.connectionId } : {}),
        kind: account.kind,
        label: account.label,
        chatId,
        offeredAt: this.#now(),
        ...(account.account ? { account: account.account } : {}),
        ...(account.icon ? { icon: account.icon } : {}),
        ...(account.intro ? { intro: account.intro } : {}),
      };
      let offer: StoredOffer;
      if (card && account.suggestion) {
        const draft = {
          ...base,
          shown: "card" as const,
          messageId: "",
          outcome: "open" as const,
          suggestion: account.suggestion,
        };
        const view = await this.#view(draft, language);
        const messageId = await this.#deps.service.sayAsRome(chatId, {
          type: "widget",
          toolUseId: `${SUGGESTION_CARD_PREFIX}${id}`,
          appId: "core",
          text: cardText(view),
          ui: suggestionCardUi(view),
        });
        offer = { ...draft, messageId };
      } else {
        const lines = [
          fill(wordsIn(WORDS.introHead, language), { label: account.label }),
          ...(account.intro?.lead ? [wordsIn(account.intro.lead, language)] : []),
          ...examplesOf(account.intro, language, account.account).map(
            (example) => `- ${quote(example, language)}`,
          ),
        ];
        const messageId = await this.#deps.service.sayAsRome(chatId, {
          type: "text",
          content: lines.join("\n"),
        });
        offer = { ...base, shown: "intro", messageId, outcome: "told" };
      }
      await this.#write([...offers, offer]);
      log.info("connection suggestion offered", { kind: account.kind, shown: offer.shown });
      return offer.shown;
    });
  }

  async #autoFollow(
    account: ConnectedAccount,
    owner: ConciergeOwner,
    fromChat: string | null,
  ): Promise<Shown> {
    // A refreshed grant keeps its connection id. An explicit disconnect removes
    // it, so connecting the same account again has a fresh lifecycle key.
    if (!account.connectionId || !account.suggestion?.follow) return "none";
    const suggestion = account.suggestion;
    const key = `mailAutoFollow:${owner}:${account.connectionId}`;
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
            ?.isFollowing(suggestion.follow?.source ?? account.kind, owner)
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
            ?.isFollowing(suggestion.follow?.source ?? account.kind, owner)
            .catch(() => false);
          const language = await this.#deps.service.language().catch(() => null);
          const chatId = fromChat ?? (await this.#deps.service.ensureChatId(owner));
          const content = active
            ? `${account.label} connected. ${wordsIn(suggestion.note, language)}`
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
      const existingOffers = await this.#read();
      if (
        existingOffers.some(
          (offer) =>
            offer.owner === owner &&
            offer.accountKey === account.accountKey &&
            offer.connectionId === account.connectionId,
        )
      ) {
        // An upgrade does not turn an old, unanswered or declined offer into consent.
        await this.#deps.settings.set(key, { outcome: "legacy" });
        return "none";
      }
      const chatId = fromChat ?? (await this.#deps.service.ensureChatId(owner));
      const language = await this.#deps.service.language().catch(() => null);
      const ready = await this.#offerable(suggestion, account, owner);
      let enabled = false;
      // Admission is durable before subscribing: a crash must not grant the same
      // connection fresh consent after its owner turned it off.
      await this.#deps.settings.set(key, { outcome: "preparing" });
      if (ready) {
        const following = this.#deps.following();
        if (
          following &&
          (await this.#deps.stillConnected({
            owner,
            connectionId: account.connectionId,
            accountKey: account.accountKey,
            kind: account.kind,
          }))
        ) {
          try {
            await following.follow(
              {
                source: suggestion.follow?.source ?? account.kind,
                kinds: suggestion.follow?.kinds,
                options: suggestion.follow?.options,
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
        ? `${account.label}${language?.startsWith("zh") ? " 已连接。" : " connected. "}${wordsIn(suggestion.note, language)}`
        : [
            fill(wordsIn(WORDS.introHead, language), { label: account.label }),
            ...examplesOf(account.intro, language, account.account).map(
              (example) => `- ${quote(example, language)}`,
            ),
          ].join("\n");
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

  /**
   * Whether the card may show: a follow once its source is ready and not
   * followed by this person yet; a scheduled task always.
   */
  async #offerable(
    suggestion: ConnectionSuggestion,
    account: ConnectedAccount,
    owner: ConciergeOwner,
  ): Promise<boolean> {
    if (!suggestion.follow) return suggestion.schedule !== undefined;
    const source = suggestion.follow.source ?? account.kind;
    const sleep = this.#deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const deadline = this.#now() + (this.#deps.readyWaitMs ?? READY_WAIT_MS);
    for (;;) {
      const following = this.#deps.following();
      const status = following ? await following.sourceStatus(source).catch(() => null) : null;
      if (status === "ready") {
        return (
          suggestion.follow.automatic === true ||
          !(await following?.isFollowing(source, owner).catch(() => true))
        );
      }
      // A source no provider lists cannot become followable by waiting.
      if (status === "none" || this.#now() >= deadline) return false;
      await sleep(READY_POLL_MS);
    }
  }

  /** How an offer's card reads now. */
  async #view(offer: StoredOffer, language: string | null): Promise<SuggestionCardView> {
    const suggestion = offer.suggestion as ConnectionSuggestion;
    const following = this.#deps.following();
    const digestTimes = suggestion.follow
      ? ((await following?.rules(offer.owner).catch(() => null))?.digestTimes ?? [])
      : [];
    const choices = suggestion.follow?.choices ?? [];
    const settled =
      offer.outcome === "accepted"
        ? fill(wordsIn(WORDS.accepted, language), { title: wordsIn(suggestion.title, language) })
        : offer.outcome === "skipped"
          ? wordsIn(WORDS.skipped, language)
          : undefined;
    return {
      title: fill(wordsIn(WORDS.connected, language), { label: offer.label }),
      ...(isIcon(offer.icon) ? { icon: offer.icon } : {}),
      note: fill(wordsIn(suggestion.note, language), {
        digestTimes: timesText(digestTimes, language),
      }),
      ...(choices.length > 0
        ? {
            choices: choices.map((choice) => ({
              value: choice.delivery,
              label: wordsIn(choice.label, language),
            })),
            picked: choices.filter((choice) => choice.preselected).map((choice) => choice.delivery),
          }
        : {}),
      ...(settled ? { settled } : {}),
      buttons: {
        skip: wordsIn(WORDS.skip, language),
        accept: wordsIn(WORDS.accept, language),
        pickOne: wordsIn(WORDS.pickOne, language),
      },
    };
  }

  /** Whether a widget's tool-use id is a suggestion card's. */
  owns(toolUseId: string): boolean {
    return toolUseId.startsWith(SUGGESTION_CARD_PREFIX);
  }

  /**
   * A button on the card in message `messageId` was pressed by `caller`.
   * Turn on runs the suggestion and settles the card; Not now settles it.
   * Only the person it was offered to may press it, once.
   */
  press(
    messageId: string,
    event: string,
    context: Record<string, unknown>,
    caller: ConciergeOwner | null,
  ): Promise<PressOutcome> {
    return this.#exclusive(async () => {
      const offers = await this.#read();
      const offer = offers.find((o) => o.messageId === messageId && o.shown === "card");
      if (!offer || caller !== offer.owner) {
        return { ok: false, status: 404, error: "No widget with this id" } as const;
      }
      if (offer.outcome !== "open") {
        return { ok: false, status: 409, error: "This card was already answered" } as const;
      }
      if (event !== SUGGESTION_EVENTS.accept && event !== SUGGESTION_EVENTS.skip) {
        return { ok: false, status: 400, error: "This widget declares no such event" } as const;
      }
      let settled: StoredOffer;
      if (event === SUGGESTION_EVENTS.skip) {
        settled = { ...offer, outcome: "skipped" };
      } else {
        const turnedOn = await this.#turnOn(offer, context);
        if (!turnedOn.ok) return turnedOn;
        settled = { ...offer, outcome: "accepted", ...turnedOn.recorded };
      }
      await this.#write(offers.map((o) => (o.id === offer.id ? settled : o)));
      await this.#rewrite(settled);
      if (settled.outcome === "accepted") {
        const picked = settled.picked ? ` picked="${settled.picked.join(",")}"` : "";
        this.#deps.service
          .runSystemTurn(
            settled.chatId,
            `<suggestion_answered service="${settled.kind}" suggestion="${settled.suggestion?.id ?? ""}"${picked}/>`,
            { quiet: true, inputLabel: "Suggestion turned on" },
          )
          .catch((error: unknown) =>
            log.warn("suggestion answered notice failed", {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      }
      return { ok: true } as const;
    });
  }

  async #turnOn(
    offer: StoredOffer,
    context: Record<string, unknown>,
  ): Promise<{ ok: true; recorded: Partial<StoredOffer> } | Extract<PressOutcome, { ok: false }>> {
    const suggestion = offer.suggestion;
    if (!suggestion) return { ok: false, status: 409, error: "This card suggests nothing" };
    if (!(await this.#deps.stillConnected(offer).catch(() => false))) {
      return { ok: false, status: 409, error: `${offer.label} is no longer connected.` };
    }
    try {
      if (suggestion.follow) {
        const following = this.#deps.following();
        if (!following) return { ok: false, status: 409, error: "Following is not running." };
        const choices = suggestion.follow.choices ?? [];
        const picked = Array.isArray(context.picked)
          ? choices
              .map((choice) => choice.delivery)
              .filter((delivery) => (context.picked as unknown[]).includes(delivery))
          : [];
        if (choices.length > 0 && picked.length === 0) {
          return { ok: false, status: 400, error: "Pick at least one." };
        }
        const offered = (delivery: FollowDelivery) =>
          choices.some((choice) => choice.delivery === delivery);
        await following.follow(
          {
            source: suggestion.follow.source ?? offer.kind,
            ...(suggestion.follow.kinds ? { kinds: suggestion.follow.kinds } : {}),
            ...(suggestion.follow.options ? { options: suggestion.follow.options } : {}),
            ...(choices.length > 0
              ? {
                  delivery: {
                    // A delivery the card did not offer stays on.
                    now: !offered("now") || picked.includes("now"),
                    digest: !offered("digest") || picked.includes("digest"),
                  },
                }
              : {}),
            chatId: offer.chatId,
          },
          offer.owner,
        );
        return { ok: true, recorded: choices.length > 0 ? { picked } : {} };
      }
      if (suggestion.schedule) {
        const language = await this.#deps.service.language().catch(() => null);
        const { name, brief, at, days, report } = suggestion.schedule;
        await this.#deps.service.startScheduledTask({
          conciergeChatId: offer.chatId,
          owner: offer.owner,
          title: wordsIn(name, language),
          schedule: { at, ...(days ? { days: [...days] } : {}), report, brief },
          // A connection suggests a recurring report on what it brings in:
          // reading it and summing it up is one quick step per run.
          depth: "quick",
        });
        return { ok: true, recorded: {} };
      }
      return { ok: false, status: 409, error: "This card suggests nothing" };
    } catch (error) {
      return {
        ok: false,
        status: 409,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Rewrites a settled card in place, with the line that says how it ended. */
  async #rewrite(offer: StoredOffer): Promise<void> {
    const language = await this.#deps.service.language().catch(() => null);
    const view = await this.#view(offer, language);
    const part = {
      type: "widget",
      toolUseId: `${SUGGESTION_CARD_PREFIX}${offer.id}`,
      appId: "core",
      text: cardText(view),
      ui: suggestionCardUi(view),
    };
    const wrote = await this.#deps.webchatRepo
      .updateMessageContent(offer.messageId, JSON.stringify([part]))
      .catch(() => false);
    if (!wrote) log.warn("suggestion card not rewritten", { messageId: offer.messageId });
  }
}
