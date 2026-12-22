import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentMention, ChatSession } from "@/lib/chat-types";
import { type ChatKind, isProjectChat } from "@/lib/chat-session";
import { getSession, listChatAgents, readSession } from "@/lib/chat-api";
import { artifactOwnerId } from "@/lib/artifact-name";
import { prettyAgentName } from "@/lib/agent-name";
import { usePresentationMode } from "@/lib/presentation-mode";
import { useSessionsChanged } from "@/lib/session-events";

export interface SessionIdentity {
  /**
   * True while an existing session's metadata is being fetched (a session id is
   * set but its first fetch has not settled). False for a draft with no id.
   */
  loading: boolean;
  /** The session's display name, or null while loading / unnamed. */
  sessionName: string | null;
  model: string | null;
  /** The model picked for this chat, or null when it follows its pin. */
  largeModelSelection: string | null;
  /**
   * The model the chat's next turn runs, as core names it: null when it
   * cannot, undefined while unknown, as for a draft or from an older server.
   */
  nextModel: string | null | undefined;
  /** The model the Auto row of the chat's model menu names (`autoRowModel`). */
  autoModel: string | null | undefined;
  /** A fork chat promoted to a chat: it still runs on its branch. */
  isForkChat: boolean;
  /** Provider-reported effort of the session's last successful turn, or null when unknown. */
  reasoningEffort: string | null;
  /**
   * The effort the chat stores, which its turns run at, as a task chat stores
   * its depth's; null when it takes the dashboard's.
   */
  savedReasoningEffort: string | null;
  /** A task chat's depth, when its stored model and effort tell it. */
  taskDepth: string | null;
  /** The session's locked agent, resolved to its owning app's label + icon. */
  pinnedAgentMention: AgentMention | null;
  /** ISO timestamp when the session was archived, or null when not archived. */
  archivedAt: string | null;
  /** ISO timestamp when its owner pinned the chat, or null when not pinned. */
  pinnedAt: string | null;
  /**
   * Whether a turn of this chat can be forked: in a common chat or a fork
   * chat, and not in a main, topic or task chat.
   */
  forkable: boolean;
  /** A task chat the Concierge started. */
  isTaskChat: boolean;
  /** For a task chat: the Concierge chat it reports to, or null. */
  taskOf: { conciergeChatId: string; conciergeChatName: string; main: boolean } | null;
  /** The chat's project, as the chat list names it, or null while loading. */
  projectPath: string | null;
  /** What kind the chat is, as core says, or null while it is read. */
  kind: ChatKind | null;
  /**
   * What the chat is pinned to while it does not follow the default provider,
   * or null while it follows it. docs/domains/agents.md#pinned-chat
   */
  pinnedModel: NonNullable<ChatSession["pinnedModel"]> | null;
  /**
   * Whether the caller changes the chat's own settings, such as the pin of a
   * chat on a connection, which only the owner who keeps it changes.
   */
  canChangeSettings: boolean;
  /** Takes the chat as a write returned it, such as Back to default or a model pick. */
  applySession: (session: ChatSession) => void;
  /** Reads again what the chat runs on, as after a turn of it. */
  refreshModels: () => Promise<void>;
}

/**
 * The model the chat's selector shows: null (Auto) while the chat follows the
 * default, even when Rome stored a model for it, such as a Concierge chat's
 * strength or the one Back to default keeps. Only a pinned chat shows its
 * model. An older server that says neither shows what it stored.
 * docs/domains/agents.md#pinned-chat
 */
export function shownSelection(session: ChatSession | null | undefined): string | null {
  if (session?.followsDefault === true) return null;
  return session?.largeModelSelection ?? null;
}

/**
 * The model the Auto row of a chat's model menu names: what the chat runs on
 * Auto. A chat on a model of its own names the one picking Auto would run, and
 * a chat on Auto its next turn's. A chat held on a provider with no model of
 * its own shows Auto while its next turn runs there, so it names none.
 * Undefined while unknown, as from an older server.
 * docs/domains/agents.md#pinned-chat
 */
export function autoRowModel(session: ChatSession | null | undefined): string | null | undefined {
  if (shownSelection(session) !== null) return session?.autoModel ?? null;
  return session?.followsDefault === false ? null : session?.nextModel;
}

/** The pin a session reports, or null while it follows the default. */
function pinnedModelOf(session: ChatSession | null | undefined) {
  return session?.followsDefault === false ? (session.pinnedModel ?? null) : null;
}

/**
 * Resolve a chat session's display identity — its name and the locked agent's
 * app label / icon. The session row only stores the global agent name, so we hit
 * /api/chat/agents to recover the app's display label; failures fall back to the
 * agent id. Shared by the desktop chat navbar (Chat) and the mobile header bar
 * (FreeGrid) so both render the same identity from one place.
 *
 * This hook is also the single choke point for presentation mode: while it is
 * on, the pinned-agent mention is reported as null, so every consumer (navbar,
 * per-turn identity, composer chip, mobile header) falls back to the main
 * assistant's rendering without knowing the mode exists.
 */
export function useSessionIdentity(sessionId: string | null | undefined): SessionIdentity {
  const presentationMode = usePresentationMode();
  const sessionGeneration = useRef(0);
  const [model, setModel] = useState<string | null>(null);
  const [largeModelSelection, setLargeModelSelection] = useState<string | null>(null);
  const [nextModel, setNextModel] = useState<string | null | undefined>(undefined);
  const [autoModel, setAutoModel] = useState<string | null | undefined>(undefined);
  const [isForkChat, setIsForkChat] = useState(false);
  const [reasoningEffort, setReasoningEffort] = useState<string | null>(null);
  const [savedReasoningEffort, setSavedReasoningEffort] = useState<string | null>(null);
  const [taskDepth, setTaskDepth] = useState<string | null>(null);
  const [sessionName, setSessionName] = useState<string | null>(null);
  const [pinnedAgentMention, setPinnedAgentMention] = useState<AgentMention | null>(null);
  const [archivedAt, setArchivedAt] = useState<string | null>(null);
  const [pinnedAt, setPinnedAt] = useState<string | null>(null);
  const [forkable, setForkable] = useState(false);
  const [isTaskChat, setIsTaskChat] = useState(false);
  const [taskOf, setTaskOf] = useState<SessionIdentity["taskOf"]>(null);
  const [projectPath, setProjectPath] = useState<string | null>(null);
  const [kind, setKind] = useState<ChatKind | null>(null);
  const [pinnedModel, setPinnedModel] = useState<SessionIdentity["pinnedModel"]>(null);
  const [canChangeSettings, setCanChangeSettings] = useState(false);
  // The session id whose first fetch has settled (success or failure). Keyed by
  // id so switching sessions is "loading" again with no reset-effect flash.
  const [settledSessionId, setSettledSessionId] = useState<string | null>(null);

  // What the chat runs on has several sources: each read, and each write's
  // answer. They are shown in the order they were asked, a write's answer
  // counting as asked when it comes, so a read from before a model change
  // that answers after it never puts the old model back.
  const modelsOrder = useRef({ asked: 0, shown: 0 });
  const askModels = useCallback(() => ++modelsOrder.current.asked, []);
  const showModels = useCallback((session: ChatSession | null, asked: number) => {
    if (asked < modelsOrder.current.shown) return;
    modelsOrder.current.shown = asked;
    setModel(session?.model ?? null);
    setLargeModelSelection(shownSelection(session));
    setNextModel(session?.nextModel);
    setAutoModel(autoRowModel(session));
    setPinnedModel(pinnedModelOf(session));
    // An older server's answer leaves these out: what is shown stays.
    if (!session || session.savedReasoningEffort !== undefined) {
      setSavedReasoningEffort(session?.savedReasoningEffort ?? null);
    }
    if (!session || session.taskDepth !== undefined) setTaskDepth(session?.taskDepth ?? null);
  }, []);

  useEffect(() => {
    sessionGeneration.current += 1;
    if (!sessionId) {
      setPinnedAgentMention(null);
      setModel(null);
      setLargeModelSelection(null);
      setNextModel(undefined);
      setAutoModel(undefined);
      setIsForkChat(false);
      setReasoningEffort(null);
      setSavedReasoningEffort(null);
      setTaskDepth(null);
      setSessionName(null);
      setArchivedAt(null);
      setPinnedAt(null);
      setForkable(false);
      setProjectPath(null);
      setKind(null);
      setPinnedModel(null);
      setCanChangeSettings(false);
      return;
    }
    setPinnedModel(null);
    setModel(null);
    setLargeModelSelection(null);
    setNextModel(undefined);
    setAutoModel(undefined);
    setIsForkChat(false);
    setReasoningEffort(null);
    setSavedReasoningEffort(null);
    setTaskDepth(null);
    // Drop the previous session's identity so it never shows under the new id.
    setSessionName(null);
    setPinnedAgentMention(null);
    let cancelled = false;
    const asked = askModels();
    (async () => {
      try {
        const [session, groups] = await Promise.all([
          getSession(sessionId),
          listChatAgents().catch(() => []),
        ]);
        if (cancelled) return;
        setSettledSessionId(sessionId);
        setSessionName(session?.name ?? null);
        showModels(session, asked);
        setIsForkChat(!!session?.parentSessionId);
        setReasoningEffort(session?.reasoningEffort ?? null);
        setArchivedAt(session?.archivedAt ?? null);
        setPinnedAt(session?.pinnedAt ?? null);
        setForkable(!!session && isProjectChat(session.kind));
        setIsTaskChat(session?.kind === "task");
        setTaskOf(session?.taskOf ?? null);
        setProjectPath(session?.projectPath ?? null);
        setKind(session?.kind ?? null);
        setCanChangeSettings(session?.canChangeSettings === true);
        const agentName = session?.agentName ?? null;
        if (!agentName) {
          setPinnedAgentMention(null);
          return;
        }
        let appId = artifactOwnerId(agentName) ?? "";
        let appLabel = prettyAgentName(appId || agentName);
        let iconUrl: string | null = null;
        const owner = groups.find((g) => g.agents.some((a) => a.name === agentName));
        if (owner) {
          appId = owner.ownerId;
          appLabel = owner.label;
          iconUrl = owner.iconUrl;
        }
        if (!cancelled) {
          setPinnedAgentMention({ appId, appLabel, agentName, iconUrl });
        }
      } catch {
        if (!cancelled) {
          setSettledSessionId(sessionId);
          setModel(null);
          setLargeModelSelection(null);
          setNextModel(undefined);
          setAutoModel(undefined);
          setIsForkChat(false);
          setReasoningEffort(null);
          setSavedReasoningEffort(null);
          setTaskDepth(null);
          setSessionName(null);
          setPinnedAgentMention(null);
          setArchivedAt(null);
          setPinnedAt(null);
          setForkable(false);
          setIsTaskChat(false);
          setTaskOf(null);
          setKind(null);
          setPinnedModel(null);
          setCanChangeSettings(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      sessionGeneration.current += 1;
    };
  }, [sessionId, askModels, showModels]);

  // Keep the archived and pinned flags (and name) in sync when EITHER archive entry point
  // mutates sessions — the navbar handlers here or the sidebar's row actions,
  // which both emit the sessions-changed event. Without this, archiving the
  // currently open chat from the sidebar would leave this view editable until
  // the next send hit the server's 409. Refetch only the session (not agents,
  // which don't change on archive) to keep the listener cheap.
  useSessionsChanged(() => {
    if (!sessionId) return;
    const generation = sessionGeneration.current;
    const asked = askModels();
    void (async () => {
      try {
        const session = await getSession(sessionId);
        if (generation !== sessionGeneration.current) return;
        setSessionName(session?.name ?? null);
        showModels(session, asked);
        setIsForkChat(!!session?.parentSessionId);
        setReasoningEffort(session?.reasoningEffort ?? null);
        setArchivedAt(session?.archivedAt ?? null);
        setPinnedAt(session?.pinnedAt ?? null);
        setForkable(!!session && isProjectChat(session.kind));
        setIsTaskChat(session?.kind === "task");
        setTaskOf(session?.taskOf ?? null);
        setProjectPath(session?.projectPath ?? null);
        setKind(session?.kind ?? null);
        setCanChangeSettings(session?.canChangeSettings === true);
      } catch {
        // Best effort; the next mount / event reconciles.
      }
    })();
  });

  // The chat open now, read when a write answers: a write made in chat A
  // that answers after the guardian moved to B must not land on B.
  const openSessionId = useRef(sessionId);
  openSessionId.current = sessionId;
  const applySession = useCallback(
    (session: ChatSession) => {
      if (session.id === openSessionId.current) showModels(session, askModels());
    },
    [askModels, showModels],
  );
  const refreshModels = useCallback(async () => {
    const id = openSessionId.current;
    if (!id) return;
    const asked = askModels();
    // Best effort, as the refresh above is.
    const session = await readSession(id).catch(() => null);
    if (session && session.id === openSessionId.current) showModels(session, asked);
  }, [askModels, showModels]);

  return {
    loading: !!sessionId && settledSessionId !== sessionId,
    sessionName,
    model,
    largeModelSelection,
    nextModel,
    autoModel,
    isForkChat,
    reasoningEffort,
    savedReasoningEffort,
    taskDepth,
    pinnedAgentMention: presentationMode ? null : pinnedAgentMention,
    archivedAt,
    pinnedAt,
    forkable,
    isTaskChat,
    taskOf,
    projectPath,
    kind,
    pinnedModel,
    canChangeSettings,
    applySession,
    refreshModels,
  };
}
