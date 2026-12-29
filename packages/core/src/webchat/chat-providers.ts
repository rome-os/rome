// Which provider a chat runs on when it does not follow the default: the
// guardian switched only this chat from a card, or changed the default
// without moving the chats already there. Such a chat is pinned to a model
// (docs/domains/agents.md#pinned-chat), and one "Back to default" lets it
// follow again. Unmoved chats are held wherever their sessions run: a web
// chat by its stored model, and any other conversation (a fork, a channel's
// chat, the subagents under either) by its session's key, held on the old
// provider.

import {
  canonicalModelSelection,
  followingSelection,
  isModelSelectionId,
  MODEL_SELECTIONS,
  type ModelTier,
  providerOfDefault,
  selectionOfStrength,
  walkToRoot,
  type AccountedProviderId,
  type DefaultProvider,
  type DefaultProviderChange,
  type ModelAccounts,
  type ModelSelectionId,
} from "../agent/index.js";
import { chatSessionKey, webchatSessionKey } from "../core/agent-session-key.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { createLogger } from "../logger.js";
import type { WebChatRepository } from "./repository.js";

const WEBCHAT = "webchat:";

/** The conversations held on a provider, by their root session key. */
export const HELD_SESSIONS_SETTING_KEY = "heldSessions";

/**
 * A one-off run's key, `<agent>:<uuid v4>` as `adhocSessionKey` writes it,
 * which no later turn reuses. A web chat's key is never one: its id is a
 * uuid v7.
 */
const ADHOC_KEY =
  /^(?!webchat:)[^:]+:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * How recent a conversation's last turn must be for a change of the default
 * to hold it: older ones are not reopened often enough to be worth keeping.
 */
export const HELD_SESSION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** What a chat runs on when it does not follow the default, as the chat APIs show it. */
export interface PinnedModel {
  /** `owner` when its owner picked the model, `kept` when a card or a change of the default kept it. */
  by: "owner" | "kept";
  providerId: string;
  /** Null for a conversation held with no model of its own, such as a fork: it runs the model it last ran there. */
  selection: string | null;
  model: string | null;
}

/**
 * The model a chat is pinned to, or null when it follows the default. An
 * owner's pick and a kept chat are pinned. A selection Rome made is not.
 * `held` is the provider the chat's conversation is held on, for a chat with
 * no stored model, such as a fork.
 */
export function pinnedModelOf(
  chat: { largeModelSelection?: string | null; largeModelSelectionBy?: string | null },
  held?: AccountedProviderId,
): PinnedModel | null {
  const stored = chat.largeModelSelection ?? null;
  const by = chat.largeModelSelectionBy ?? null;
  if (isModelSelectionId(stored)) {
    const selection = MODEL_SELECTIONS[stored];
    // A model stored with no record of who chose it is its owner's, from before the record.
    if (by === "owner" || by === null || by === "kept") {
      return {
        by: by === "kept" ? "kept" : "owner",
        providerId: selection.providerId,
        selection: stored,
        model: selection.model,
      };
    }
    // A model Rome chose, while the conversation is held: it stays there.
    if (!held) return null;
    return selection.providerId === held
      ? { by: "kept", providerId: held, selection: stored, model: selection.model }
      : { by: "kept", providerId: held, selection: null, model: null };
  }
  if (stored && stored !== "auto") {
    return { by: "owner", providerId: held ?? "unknown", selection: stored, model: stored };
  }
  if (!held) return null;
  return { by: "kept", providerId: held, selection: null, model: null };
}

const log = createLogger("chat-providers");

export interface ChatProvidersDeps {
  webchatRepo: Pick<
    WebChatRepository,
    | "getSession"
    | "followingChats"
    | "keptChats"
    | "modelSelectionsOf"
    | "releaseKeptChats"
    | "updateSessionLargeModelSelection"
  >;
  accounts: Pick<ModelAccounts, "read">;
  /** Where the held conversations are kept. Absent, only in memory. */
  settings?: Pick<SettingsRepository, "get" | "set">;
  /** The default now, so a chat that goes back to it runs its strength there. */
  currentDefault?: () => DefaultProvider | null;
  /**
   * The keys of the live sessions that ran a turn and were active since
   * `since`: every conversation, a fork's, a channel's and a subagent's
   * included, whatever provider its last turn ran on.
   */
  ranSince?: (since: Date) => Promise<string[]>;
  now?: () => Date;
  /** Tells a chat's live session, if one is open, the model its next turn runs. */
  selectModel: (
    chatId: string,
    agentName: string | null,
    selection: ModelSelectionId | null,
  ) => void;
  /** The model the chat's session last ran, when it ran one. */
  lastModel?: (
    chatId: string,
    agentName: string | null,
  ) => Promise<{ providerId: string; model: string } | null>;
  /** The tier the chat's agent asks for, when it names one. */
  agentTier?: (agentName: string | null) => ModelTier | undefined;
  /**
   * Forgets the session model pin of the chat's session, live or stored, so
   * its next turn resolves its model as a new chat's would.
   */
  forgetModel?: (chatId: string, agentName: string | null) => Promise<void>;
  /**
   * The model Rome picks for a chat of its kind on the default now, such as a
   * Concierge chat's strong model. Null when the chat runs by its agent's tier.
   */
  romeModel?: (chat: { id: string; agentName?: string | null }) => ModelSelectionId | null;
}

export interface ChatProviders {
  /** Loads the held conversations. `heldProvider` reads none before it. */
  ready(): Promise<void>;
  /** Before a change of the default is stored: keeps the chats there, or lets them move. */
  beforeDefaultChange(change: DefaultProviderChange): Promise<void>;
  /**
   * The provider a session is held on, by its key, read through its root, so
   * a subagent or fork stays where its conversation is. Undefined when it
   * follows the default.
   */
  heldProvider(channelThreadKey: string): AccountedProviderId | undefined;
  /**
   * Keeps one chat on `provider`, on the model its switch offered or at
   * its current strength. Null for a chat its owner picked a model for.
   */
  keep(
    chatId: string,
    provider: AccountedProviderId,
    accepted?: ModelSelectionId | null,
  ): Promise<ModelSelectionId | null>;
  /**
   * The model `keep` would move the chat to on `provider`, without moving
   * it, so a card can name it. Null where `keep` stores none.
   */
  keptOn(chatId: string, provider: AccountedProviderId): Promise<ModelSelectionId | null>;
  /**
   * "Back to default": one pinned chat follows the default again, from its
   * next run, on the model a chat that never left the default runs. A chat
   * Rome picks a model for takes that one. A kept chat runs the default at the
   * strength it runs now, since Rome chose that strength. An owner's pick
   * turns to Auto and its session forgets the model it ran, so it runs its
   * agent's tier on the default. Returns the model it runs, or null when that
   * is its agent's or it already followed the default.
   */
  follow(chatId: string): Promise<ModelSelectionId | null>;
  /**
   * Lets the chat's conversation go where its own model or the default puts
   * it, leaving its stored model as it is: an owner's pick stays theirs.
   * For a chat that is deleted, or whose owner chose Auto or Rome credits.
   */
  release(chatId: string): Promise<void>;
  /**
   * The chat's owner picks `selection`, or Auto with null, as one transition:
   * the chat stores it, its live session runs it next, and its hold follows.
   * Auto stores the model Rome picks for the chat (`autoSelection`), and lets
   * a held conversation go. A pick on another provider moves the
   * hold there, so its subagents stay with it.
   */
  pick(chatId: string, selection: ModelSelectionId | null): Promise<void>;
  /**
   * The model picking Auto stores for `chat`, as Rome's choice: a Concierge
   * chat's strong model. Null for any other chat, whose turn runs its
   * session's pin or its agent's tier.
   */
  autoSelection(chat: { id: string; agentName?: string | null }): ModelSelectionId | null;
  /**
   * How many chats a change of the default that moves existing chats would
   * move: those that follow it, the kept ones it lets follow it again, and
   * the other held conversations.
   */
  followingCount(): Promise<number>;
}

/** The selection for the exact native ID; context variants remain distinct. */
export function selectionOfModel(model: string, providerId?: string): ModelSelectionId | null {
  const matches = Object.values(MODEL_SELECTIONS).filter(
    (selection) =>
      selection.model === model && (!providerId || selection.providerId === providerId),
  );
  return matches.length === 1 ? matches[0]!.id : null;
}

export function createChatProviders(deps: ChatProvidersDeps): ChatProviders {
  /**
   * The model a chat is kept on, on `provider`: its stored model, else the one
   * its session last ran, else its agent's tier, each at the same strength.
   * The strength the chat runs never changes because it is kept. A model the
   * ChatGPT plan does not serve gives way to the stand-in the chat runs.
   */
  const on = async (
    chatId: string,
    agentName: string | null,
    stored: string | null,
    provider: AccountedProviderId,
  ): Promise<ModelSelectionId | null> => {
    // A hold can preserve a session pin without inventing a menu selection.
    if (stored && !isModelSelectionId(stored)) return null;
    const codexAccount = deps.accounts.read().openai?.account;
    const last = isModelSelectionId(stored)
      ? null
      : await deps.lastModel?.(chatId, agentName).catch(() => null);
    // On another provider, a retired model still gives its strength, through
    // its successor (docs/adrs/fixed-model-identities.md#retiring-a-model).
    const ran = isModelSelectionId(stored)
      ? stored
      : last
        ? (selectionOfModel(last.model, last.providerId) ??
          (last.providerId !== provider
            ? canonicalModelSelection(`${last.providerId}/${last.model}`)
            : null))
        : null;
    if (last?.providerId === provider && !ran) return null;
    // An Anthropic-compatible Claude serves its own models through the tier
    // mappings: a chat with no model to carry is held there on its tier.
    if (
      !ran &&
      provider === "anthropic" &&
      deps.accounts.read().anthropic?.account.authMethod === "stored-compatible"
    ) {
      return null;
    }
    if (ran) {
      // Logged out, the account no longer says what its plan serves: the model
      // the chat last ran there does.
      if (provider === "openai" && codexAccount?.loggedIn === false) {
        const before = await deps.lastModel?.(chatId, agentName).catch(() => null);
        if (before?.providerId === provider && MODEL_SELECTIONS[ran].providerId === provider) {
          return selectionOfModel(before.model, provider) ?? ran;
        }
      }
      return followingSelection(ran, provider, codexAccount);
    }
    const tier = deps.agentTier?.(agentName);
    return selectionOfStrength(provider, tier === "large" ? "strong" : "fast", codexAccount);
  };

  // The held conversations, by root session key.
  let held = new Map<string, AccountedProviderId>();
  const loaded = (async () => {
    const stored = await deps.settings?.get<unknown>(HELD_SESSIONS_SETTING_KEY).catch(() => null);
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return;
    for (const [key, provider] of Object.entries(stored as Record<string, unknown>)) {
      if (provider === "anthropic" || provider === "openai") held.set(key, provider);
    }
  })();
  // Every transition, one at a time: a chat's stored model, its live
  // session's model and the held map change together, so two at once (a
  // card's switch and Back to default) never leave them disagreeing.
  let queue: Promise<unknown> = loaded;
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  /** Inside `serial`: changes the held map from its current state, and stores it. */
  const changeHeld = async <T>(
    change: (current: Map<string, AccountedProviderId>) => Promise<T> | T,
  ): Promise<T> => {
    const next = new Map(held);
    const result = await change(next);
    if (next.size !== held.size || [...next].some(([key, value]) => held.get(key) !== value)) {
      await deps.settings?.set(HELD_SESSIONS_SETTING_KEY, Object.fromEntries(next));
      held = next;
    }
    return result;
  };
  const rootOf = (key: string) => walkToRoot(key).stored;
  const since = () => new Date((deps.now?.() ?? new Date()).getTime() - HELD_SESSION_WINDOW_MS);
  /** The conversations, by root, whose sessions were active since `from`. */
  const conversationsSince = async (from = since()) => {
    const roots = new Set<string>();
    for (const key of (await deps.ranSince?.(from)) ?? []) {
      const root = rootOf(key);
      if (!ADHOC_KEY.test(root)) roots.add(root);
    }
    return roots;
  };

  /** A model its owner picked, which `keep` leaves where it is. */
  const ownersPick = (chat: {
    largeModelSelection: string | null;
    largeModelSelectionBy?: string | null;
  }) =>
    chat.largeModelSelectionBy === "owner" ||
    (Boolean(chat.largeModelSelection) && chat.largeModelSelectionBy === null);

  const keepOn = async (
    chatId: string,
    agentName: string | null,
    stored: string | null,
    provider: AccountedProviderId,
    accepted?: ModelSelectionId | null,
  ) => {
    const selection = accepted ?? (await on(chatId, agentName, stored, provider));
    if (selection === null) return null;
    await deps.webchatRepo.updateSessionLargeModelSelection(chatId, selection, "kept");
    deps.selectModel(chatId, agentName, selection);
    return selection;
  };

  const autoSelection: ChatProviders["autoSelection"] = (chat) => deps.romeModel?.(chat) ?? null;

  return {
    ready: () => loaded,
    autoSelection,
    heldProvider: (key) => held.get(rootOf(key)),
    beforeDefaultChange: (change) =>
      serial(async () => {
        await loaded;
        if (change.moveExisting) {
          const released = await deps.webchatRepo.releaseKeptChats();
          await changeHeld((map) => map.clear());
          if (released.length > 0) {
            log.info("kept chats follow the default again", { released: released.length });
          }
          return;
        }
        // Rome credits stop the moment an account is logged in: nothing stays on them.
        if (!change.from || change.from === "rome_credits") return;
        const provider = providerOfDefault(change.from);
        const chats = (await deps.webchatRepo.followingChats()).filter(
          (chat) => !held.has(webchatSessionKey(chat.id)),
        );
        const agents = await deps.webchatRepo.modelSelectionsOf(chats.map((chat) => chat.id));
        for (const chat of chats) {
          const agentName = agents.get(chat.id)?.agentName ?? null;
          await keepOn(chat.id, agentName, chat.largeModelSelection, provider);
        }
        // Every other conversation active lately stays on the old default too:
        // a fork, a channel's chat, and the subagents under them and under the
        // chats. It follows the default, so the old default is where it runs,
        // whatever provider its last turn ran on.
        const ran = await conversationsSince();
        // Every conversation with a session left, however old.
        const live = await conversationsSince(new Date(0));
        const following = new Set(chats.map((chat) => webchatSessionKey(chat.id)));
        // Where each other conversation is held: a web chat with a model of its
        // own (its owner's pick, or kept from before) is held where that model
        // runs, so its subagents stay with it. A fork whose model Rome chose is
        // kept on the old default, as a chat that follows it is.
        const holdOn = new Map<string, AccountedProviderId>();
        const roots = [...ran].filter((root) => !following.has(root) && !held.has(root));
        const rows = await deps.webchatRepo.modelSelectionsOf(
          roots
            .filter((root) => root.startsWith(WEBCHAT))
            .map((root) => root.slice(WEBCHAT.length)),
        );
        for (const root of roots) {
          holdOn.set(root, provider);
          if (!root.startsWith(WEBCHAT)) continue;
          const chatId = root.slice(WEBCHAT.length);
          const chat = rows.get(chatId);
          const stored = chat?.largeModelSelection ?? null;
          if (!chat || !isModelSelectionId(stored)) continue;
          if (chat.largeModelSelectionBy === "auto") {
            await keepOn(chatId, chat.agentName ?? null, stored, provider);
            continue;
          }
          const own = MODEL_SELECTIONS[stored].providerId;
          if (own === "anthropic" || own === "openai") holdOn.set(root, own);
        }
        const added = await changeHeld((map) => {
          // A held conversation other than a web chat goes once it has no session left.
          for (const key of [...map.keys()]) {
            if (!key.startsWith("webchat:") && !live.has(key)) map.delete(key);
          }
          const before = map.size;
          for (const key of following) map.set(key, provider);
          for (const [root, on] of holdOn) if (!map.has(root)) map.set(root, on);
          return map.size - before;
        });
        log.info("chats kept on the old default", { provider, chats: chats.length, added });
      }),
    keep: (chatId, provider, accepted) =>
      serial(async () => {
        const chat = await deps.webchatRepo.getSession(chatId);
        if (!chat || ownersPick(chat)) return null;
        const selection = await keepOn(
          chatId,
          chat.agentName ?? null,
          chat.largeModelSelection,
          provider,
          accepted,
        );
        // Its subagents and forks stay with it.
        await changeHeld((map) => map.set(webchatSessionKey(chatId), provider));
        return selection;
      }),
    keptOn: async (chatId, provider) => {
      const chat = await deps.webchatRepo.getSession(chatId);
      if (!chat || ownersPick(chat)) return null;
      return on(chatId, chat.agentName ?? null, chat.largeModelSelection, provider);
    },
    follow: (chatId) =>
      serial(async () => {
        const chat = await deps.webchatRepo.getSession(chatId);
        if (!chat) return null;
        // A chat on a connection is held under its platform address.
        const key = chatSessionKey(chat);
        const heldOn = await changeHeld((map) => {
          const was = map.get(key);
          map.delete(key);
          return was;
        });
        const pin = pinnedModelOf(chat, heldOn);
        if (!pin) return null;
        const stored = chat.largeModelSelection;
        const current = deps.currentDefault?.() ?? null;
        const agentName = chat.agentName ?? null;
        const rome = autoSelection(chat);
        let next: ModelSelectionId | null;
        if (rome) next = rome;
        // The owner chose the strength too: Auto, with the session's pin on
        // the owner's model forgotten, so the next turn runs its agent's tier
        // on the default, as a new chat's would.
        else if (pin.by === "owner") {
          await deps.webchatRepo.updateSessionLargeModelSelection(chatId, null, "auto");
          await deps.forgetModel?.(chatId, agentName);
          deps.selectModel(chatId, agentName, null);
          return null;
        }
        // Held with no model of its own, as a fork is: it follows the
        // default at the strength of the model it last ran, as Rome's choice.
        else if (!isModelSelectionId(stored)) {
          next = current ? await on(chatId, agentName, null, providerOfDefault(current)) : null;
        }
        // Kept: its strength stays, on the default's model of that strength.
        else next = followingSelection(stored, current, deps.accounts.read().openai?.account);
        // A stand-in on the same provider, for a model the ChatGPT plan does not
        // serve, runs without being stored, as `followDefault` keeps it.
        const standIn =
          !rome &&
          next !== null &&
          isModelSelectionId(stored) &&
          MODEL_SELECTIONS[next].providerId === MODEL_SELECTIONS[stored].providerId;
        await deps.webchatRepo.updateSessionLargeModelSelection(
          chatId,
          standIn ? stored : next,
          "auto",
        );
        deps.selectModel(chatId, agentName, next);
        return next;
      }),
    release: (chatId) =>
      serial(async () => {
        await changeHeld((map) => map.delete(webchatSessionKey(chatId)));
      }),
    pick: (chatId, selection) =>
      serial(async () => {
        const chat = await deps.webchatRepo.getSession(chatId);
        if (!chat) return;
        const stored = selection ?? autoSelection(chat);
        await deps.webchatRepo.updateSessionLargeModelSelection(
          chatId,
          stored,
          selection ? "owner" : "auto",
        );
        deps.selectModel(chatId, chat.agentName ?? null, stored);
        // A chat on a connection is held under its platform address.
        const key = chatSessionKey(chat);
        const provider = selection ? MODEL_SELECTIONS[selection].providerId : null;
        await changeHeld((map) => {
          if (provider === null) map.delete(key);
          else if (map.has(key) && (provider === "anthropic" || provider === "openai")) {
            map.set(key, provider);
          }
        });
      }),
    async followingCount() {
      await loaded;
      const [following, kept] = await Promise.all([
        deps.webchatRepo.followingChats(),
        deps.webchatRepo.keptChats(),
      ]);
      const counted = new Set(
        [...following.map((chat) => chat.id), ...kept].map((id) => webchatSessionKey(id)),
      );
      // The other conversations a checked change would move: those held, and
      // those active lately, which follow the default. A fork chat counts; a
      // chat its owner picked a model for never moves with the default.
      const keys = [...new Set([...held.keys(), ...(await conversationsSince())])].filter(
        (key) => !counted.has(key),
      );
      const rows = await deps.webchatRepo.modelSelectionsOf(
        keys.filter((key) => key.startsWith(WEBCHAT)).map((key) => key.slice(WEBCHAT.length)),
      );
      let others = 0;
      for (const key of keys) {
        if (key.startsWith(WEBCHAT)) {
          const chat = rows.get(key.slice(WEBCHAT.length));
          if (!chat || pinnedModelOf(chat)?.by === "owner") continue;
        }
        others++;
      }
      return counted.size + others;
    },
  };
}
