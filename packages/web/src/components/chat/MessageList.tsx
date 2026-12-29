import type { MessageWritingEvent } from "@rome/api-types/concierge";
import { memo, type ReactNode, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  TraceSegment,
  TraceSnapshot,
  TraceSubagentSummary,
  TraceSummary,
} from "@rome/api-types/trace-segments";
import { CollapsedTraceButton } from "@/components/agent-trace/AgentTrace";
import type { TraceDrawerTarget } from "@/components/agent-trace/TraceDrawer";
import { renderFlatEntries } from "@/components/chat/entries";
import { ErrorEventView, hasGuidedErrorCopy } from "@/components/chat/entries/ErrorEventView";
import { parseMessageEntries } from "@/components/chat/entries/parse-entries";
import { AgentAvatar } from "@/components/chat/AgentAvatar";
import { ChatCodeBlockStateContext } from "@/components/chat/ChatCodeBlock";
import { ConciergeTranscript } from "@/components/chat/ConciergeTranscript";
import { ModelSwitchNotice } from "@/components/chat/ModelSwitchNotice";
import { TurnActions, turnCopyText } from "@/components/chat/TurnActions";
import { DelegatedSubagentGroup } from "@/components/chat/DelegatedSubagentGroup";
import { MessageRow } from "@/components/chat/MessageRow";
import { LiveTail } from "@/components/chat/LiveTail";
import { TurnSummaryGroup } from "@/components/chat/TurnSummaryGroup";
import { TraceTrigger } from "@/components/chat/TraceTrigger";
import { UserMessage } from "@/components/chat/UserMessage";
import { QuoteScope } from "@/components/chat/reply/QuoteScope";
import {
  lastTextMessage,
  turnAnswerText,
  type ReplySource,
} from "@/components/chat/reply/reply-source";
import type { AgentIdentity, ChatRow } from "@/components/chat/chat-view";
import { StatusLineNotice } from "@/components/chat/StatusLineNotice";
import { EMPTY_LIVE_TEXT, type LiveTextStore } from "@/hooks/live-text";
import type { ChatMessage } from "@/lib/chat-types";
import { SelectableRow } from "@/components/chat/SelectableRow";

// The block-level callbacks + resolved-interaction map threaded into
// renderFlatEntries — a single bag instead of six loose props.
export interface BlockActions {
  onApprovalResolved: () => void;
  onSubmitAppComponent: (
    sessionId: string,
    toolUseId: string,
    output: Record<string, unknown>,
    summary?: string,
  ) => void | Promise<void>;
  onDismissAppComponent: (sessionId: string, toolUseId: string) => void | Promise<void>;
  interactionResults: Map<string, Record<string, unknown>>;
}

// The transient live preview of the floor session's in-flight turn — only the
// block being typed right now. Completed blocks (commentary) and cards are
// persisted live and render in the transcript above this tail.
export interface LivePreview {
  isStreaming: boolean;
  runningTurnId: string | null;
  /** The running turn is housekeeping for the agent, so the Concierge chat holds back its typing indicator. */
  quiet?: boolean;
  /** How the running turn shows the typing dots, as the server last said (`message_writing`). */
  writing?: MessageWritingEvent | null;
  snapshot: TraceSnapshot | null;
  /**
   * The text block being typed. A store rather than a string, so each delivery
   * renders the live row alone and not the chat (see {@link LiveTail}).
   */
  textStore: LiveTextStore;
  blockIx?: number;
  textThroughOrdinal?: number;
  identity: AgentIdentity;
}

// While inline share selection is on (`selection` is set), every selectable turn
// in the transcript gets a checkbox + click target so the guardian picks the
// turns to freeze directly on the messages instead of in a separate list. Only
// rows belonging to `selectableSessionId` (the main session) are checkable.
export interface ShareSelection {
  selectedTurns: Set<string>;
  selectableSessionId: string;
  onToggleTurn: (turnId: string) => void;
}

export interface MessageListProps {
  // Pre-grouped speaker rows (built in chat-view, memoized in Chat).
  rows: ChatRow[];
  live: LivePreview;
  selection?: ShareSelection;
  // Stick-to-bottom observes this content-sized wrapper. It must NOT be the
  // flex column whose min-height is floored to the viewport: content
  // growing inside that floor wouldn't resize it, so the ResizeObserver would
  // never fire for a late-expanding component.
  contentRef: (node: HTMLElement | null) => void;
  onOpenLiveTrace: () => void;
  onOpenStoredTrace: (target: TraceDrawerTarget) => void;
  onOpenSubagentTrace?: (node: TraceSubagentSummary) => void;
  activeTraceTarget?: TraceDrawerTarget | null;
  subagentIconByName?: ReadonlyMap<string, string | null>;
  actions: BlockActions;
  // Render inline turn actions (feedback, and the fork button where `fork`
  // allows it) next to the copy button under settled agent turns.
  // Guardian-only, so the live chat opts in while read-only surfaces (public
  // share, sessions viewer) omit them.
  feedback?: boolean;
  /** Offers the fork button under settled turns: only in a common chat or a fork chat. */
  fork?: boolean;
  /** `concierge` shows a texting transcript (see ConciergeTranscript). Defaults to `default`. */
  variant?: ChatVariant;
  /** In a `concierge` transcript, the id of the first message that was unread when the chat opened. */
  unreadFrom?: string | null;
  /** In a `concierge` transcript, the messages a voice conversation spoke, which enter in place. */
  voiced?: ReadonlySet<string>;
  /**
   * The transcript's last row, after the newest message: it scrolls with the
   * chat, and new messages land above it. The pinned-chat hint is one.
   */
  tail?: ReactNode;
}

/** How a chat presents itself. `concierge` is the texting-style Concierge chat. */
export type ChatVariant = "default" | "concierge";

function ArchivedTraceNote() {
  const { t } = useTranslation("activity");
  return <p className="px-3 text-aux text-muted-foreground">{t("trace.archived")}</p>;
}

function renderTrace(
  trace: ChatMessage,
  onOpen: (target: TraceDrawerTarget) => void,
  errorExplained = false,
) {
  if (trace.traceArchived) return null;
  return trace.traceSummary ? (
    <TraceTrigger
      messageId={trace.id}
      sessionId={trace.sessionId}
      turnId={trace.turnId ?? null}
      summary={trace.traceSummary}
      onOpen={onOpen}
      errorExplained={errorExplained}
    />
  ) : null;
}

/** A provider failure card in the turn says why it failed, and what to do. */
function hasProviderCard(messages: readonly ChatMessage[]): boolean {
  return messages.some((message) => message.content.includes('"provider_failure"'));
}

/**
 * A stored turn that failed with guidance, such as credits used up, shows the
 * same guidance as the composer banner did while it ran, so a reload keeps the
 * way to fix it. It sits in the row's body: the trace line above stays one line.
 */
function TraceErrorGuidance({ summary }: { summary: TraceSummary | null | undefined }) {
  if (!summary?.terminalError || !hasGuidedErrorCopy(summary.terminalErrorCode)) return null;
  return (
    <ErrorEventView
      error={summary.terminalError}
      code={summary.terminalErrorCode}
      provider={summary.terminalErrorProvider}
      reason={summary.terminalErrorReason}
    />
  );
}

function renderSubagents(
  subagents: TraceSnapshot["summary"]["subagents"],
  onOpenSubagentTrace: ((node: TraceSubagentSummary) => void) | undefined,
  activeTraceTarget: TraceDrawerTarget | null | undefined,
  subagentIconByName: ReadonlyMap<string, string | null> | undefined,
  parentSegments?: TraceSegment[],
) {
  if (!onOpenSubagentTrace || !subagents?.length) return undefined;
  return (
    <DelegatedSubagentGroup
      subagents={subagents}
      selected={activeTraceTarget}
      agentIconByName={subagentIconByName}
      parentSegments={parentSegments}
      onOpenSubagentTrace={onOpenSubagentTrace}
    />
  );
}

// Persisted WebChat text blocks retain the same identity as their live SSE
// preview. Build the lookup once per transcript change; token frames then use
// a direct `(turnId, blockIx)` lookup instead of reconstructing block order.
function indexPersistedTextRows(rows: ChatRow[]): Map<string, ChatRow> {
  const index = new Map<string, ChatRow>();
  for (const row of rows) {
    if (row.kind !== "agent") continue;
    for (const message of row.messages) {
      if (!message.turnId) continue;
      for (const part of parseMessageEntries(message)) {
        if (part.type !== "text" || part.blockIx === undefined) continue;
        index.set(`${message.turnId}:${part.blockIx}`, row);
      }
    }
  }
  return index;
}

// Stable row keys preserve inline-card drafts when the live block moves on or
// the turn ends. Memoization keeps token updates out of the historical rows.
const RowView = memo(function RowView({
  row,
  live,
  actions,
  onOpenLiveTrace,
  onOpenStoredTrace,
  onOpenSubagentTrace,
  activeTraceTarget,
  subagentIconByName,
  feedback = false,
  fork = false,
}: {
  row: ChatRow;
  live: LivePreview | null;
  actions: BlockActions;
  onOpenLiveTrace: () => void;
  onOpenStoredTrace: (target: TraceDrawerTarget) => void;
  onOpenSubagentTrace?: (node: TraceSubagentSummary) => void;
  activeTraceTarget?: TraceDrawerTarget | null;
  subagentIconByName?: ReadonlyMap<string, string | null>;
  feedback?: boolean;
  fork?: boolean;
}) {
  if (row.kind === "user") return <UserMessage msg={row.message} />;
  if (row.kind === "model_switch")
    return <ModelSwitchNotice model={row.model} fromModel={row.fromModel} quota={row.quota} />;
  if (row.kind === "status_line") return <StatusLineNotice text={row.line.text} />;
  // Only a Concierge chat runs a turn on an automated input; it draws the line itself.
  if (row.kind === "automated_input") return null;
  const avatar = <AgentAvatar iconUrl={row.identity.iconUrl} label={row.identity.name} />;
  if (row.kind === "trace") {
    const summary = row.message.traceSummary;
    const subagents = summary?.subagents;
    const plan = summary?.plan;
    return (
      <MessageRow
        name={row.identity.name}
        avatar={avatar}
        subtitle={renderTrace(row.message, onOpenStoredTrace)}
        headerAccessory={renderSubagents(
          subagents,
          onOpenSubagentTrace,
          activeTraceTarget,
          subagentIconByName,
        )}
      >
        {row.message.traceArchived ? <ArchivedTraceNote /> : null}
        <TraceErrorGuidance summary={summary} />
        {plan?.steps.length ? <TurnSummaryGroup plan={plan} live={false} /> : null}
      </MessageRow>
    );
  }
  const carded = hasProviderCard(row.messages);
  // Running turn: its persisted trace isn't written yet, so the live trace button
  // carries it. Settled turn: its stored trace.
  const subtitle = live ? (
    <CollapsedTraceButton summary={live.snapshot?.summary} onClick={onOpenLiveTrace} live />
  ) : row.trace ? (
    renderTrace(row.trace, onOpenStoredTrace, carded)
  ) : undefined;
  // Copy appears once the turn settles (`live` gone) and only when it produced
  // text — a card-only turn has nothing raw to copy.
  const copyText = live ? "" : turnCopyText(row.messages);
  // A row can group commentary and a final answer, so use its last saved message.
  const createdAt = live ? undefined : row.messages.at(-1)?.createdAt;
  // Replying to a settled turn quotes its answer, named by the turn's last row with text.
  const replyRow = live ? undefined : lastTextMessage(row.messages);
  const reply: ReplySource | null = replyRow
    ? {
        messageId: replyRow.id,
        sessionId: replyRow.sessionId,
        author: "agent",
        text: turnAnswerText(row.messages),
      }
    : null;
  // Feedback rides the same settled action row; it needs the turn identity.
  const feedbackTurn = feedback && !live ? rowTurnRef(row) : null;
  const showFeedback = !!feedbackTurn?.turnId && !!feedbackTurn.sessionId;
  const summary = live?.snapshot?.summary ?? row.trace?.traceSummary;
  const showBranch = fork && showFeedback && summary?.turnStatus === "completed";
  const subagents = summary?.subagents;
  const recapMessageId = row.messages.find((message) =>
    parseMessageEntries(message).some((block) => block.type === "turn_recap"),
  )?.id;
  // A turn whose error is stored as its own message, as a model that could not
  // be resolved is, already shows that error with its guidance.
  const showsError = row.messages.some((message) =>
    parseMessageEntries(message).some((block) => block.type === "error"),
  );
  return (
    <MessageRow
      name={row.identity.name}
      avatar={avatar}
      subtitle={subtitle}
      headerAccessory={renderSubagents(
        subagents,
        onOpenSubagentTrace,
        activeTraceTarget,
        subagentIconByName,
        live?.snapshot?.segments,
      )}
      className="group"
      footer={
        <TurnActions
          copyText={copyText}
          feedbackTurn={
            showFeedback && feedbackTurn?.turnId
              ? { sessionId: feedbackTurn.sessionId, turnId: feedbackTurn.turnId }
              : null
          }
          showBranch={showBranch}
          createdAt={createdAt}
          reply={reply}
        />
      }
    >
      {!live && row.trace?.traceArchived ? <ArchivedTraceNote /> : null}
      <QuoteScope source={reply} answerOnly>
        {row.messages.map((m) => {
          const blocks = parseMessageEntries(m);
          if (m.id !== recapMessageId) {
            return (
              <div key={m.id} data-chat-card-message={m.id} className="flex flex-col gap-1">
                {renderFlatEntries(blocks, {
                  ...actions,
                  sessionId: m.sessionId,
                  messageId: m.id,
                  turnId: m.turnId ?? undefined,
                  transcript: { live: !!live },
                })}
              </div>
            );
          }

          const recapIndex = blocks.findIndex((block) => block.type === "turn_recap");
          const recap = blocks[recapIndex];
          return (
            <div key={m.id} data-chat-card-message={m.id} className="flex flex-col gap-1">
              {renderFlatEntries(blocks.slice(0, recapIndex), {
                ...actions,
                sessionId: m.sessionId,
                messageId: m.id,
                turnId: m.turnId ?? undefined,
                transcript: { live: !!live },
              })}
              <TurnSummaryGroup
                plan={summary?.plan}
                live={!!live}
                recap={
                  recap?.type === "turn_recap"
                    ? {
                        content: recap.content,
                        audioUrl: recap.audioUrl,
                        audioMimeType: recap.audioMimeType,
                        audioDurationMs: recap.audioDurationMs,
                      }
                    : undefined
                }
              />
              {renderFlatEntries(blocks.slice(recapIndex + 1), {
                ...actions,
                sessionId: m.sessionId,
                messageId: m.id,
                turnId: m.turnId ?? undefined,
                transcript: { live: !!live },
              })}
            </div>
          );
        })}
      </QuoteScope>
      {live ? <LiveTail live={live} actions={actions} /> : null}
      {live || showsError || carded ? null : (
        <TraceErrorGuidance summary={row.trace?.traceSummary} />
      )}
      {recapMessageId ? null : <TurnSummaryGroup plan={summary?.plan} live={!!live} />}
    </MessageRow>
  );
});

// A block without an agent row at its transcript position carries its own header.
function StandaloneLiveTail({
  live,
  actions,
  onOpenLiveTrace,
  onOpenSubagentTrace,
  activeTraceTarget,
  subagentIconByName,
}: {
  live: LivePreview;
  actions: BlockActions;
  onOpenLiveTrace: () => void;
  onOpenSubagentTrace?: (node: TraceSubagentSummary) => void;
  activeTraceTarget?: TraceDrawerTarget | null;
  subagentIconByName?: ReadonlyMap<string, string | null>;
}) {
  return (
    <MessageRow
      name={live.identity.name}
      avatar={<AgentAvatar iconUrl={live.identity.iconUrl} label={live.identity.name} />}
      subtitle={
        <CollapsedTraceButton summary={live.snapshot?.summary} onClick={onOpenLiveTrace} live />
      }
      headerAccessory={renderSubagents(
        live.snapshot?.summary.subagents,
        onOpenSubagentTrace,
        activeTraceTarget,
        subagentIconByName,
        live.snapshot?.segments,
      )}
    >
      <LiveTail live={live} actions={actions} />
      <TurnSummaryGroup plan={live.snapshot?.summary.plan} live />
    </MessageRow>
  );
}

// The (turnId, sessionId) a row belongs to, for inline share selection. Null
// turnId rows (transient/optimistic) and the standalone live tail aren't
// selectable.
function rowTurnRef(row: ChatRow): { turnId: string | null; sessionId: string } {
  if (row.kind === "model_switch") return { turnId: null, sessionId: row.sessionId };
  if (row.kind === "automated_input") return { turnId: null, sessionId: "" };
  if (row.kind === "status_line") return { turnId: null, sessionId: row.message.sessionId };
  if (row.kind === "user" || row.kind === "trace") {
    return { turnId: row.message.turnId ?? null, sessionId: row.message.sessionId };
  }
  const first = row.messages[0] ?? row.trace;
  return { turnId: first?.turnId ?? null, sessionId: first?.sessionId ?? "" };
}

export function MessageList({
  rows,
  live,
  selection,
  contentRef,
  onOpenLiveTrace,
  onOpenStoredTrace,
  onOpenSubagentTrace,
  activeTraceTarget,
  subagentIconByName,
  actions,
  feedback,
  fork,
  variant = "default",
  unreadFrom,
  voiced,
  tail,
}: MessageListProps) {
  if (variant === "concierge") {
    return (
      <ConciergeTranscript
        rows={rows}
        live={live}
        selection={selection}
        actions={actions}
        contentRef={contentRef}
        feedback={feedback}
        unreadFrom={unreadFrom}
        voiced={voiced}
        tail={tail}
      />
    );
  }
  return (
    <TranscriptMessageList
      rows={rows}
      live={live}
      selection={selection}
      contentRef={contentRef}
      onOpenLiveTrace={onOpenLiveTrace}
      onOpenStoredTrace={onOpenStoredTrace}
      onOpenSubagentTrace={onOpenSubagentTrace}
      activeTraceTarget={activeTraceTarget}
      subagentIconByName={subagentIconByName}
      actions={actions}
      feedback={feedback}
      fork={fork}
      tail={tail}
    />
  );
}

function TranscriptMessageList({
  rows,
  live,
  selection,
  contentRef,
  onOpenLiveTrace,
  onOpenStoredTrace,
  onOpenSubagentTrace,
  activeTraceTarget,
  subagentIconByName,
  actions,
  feedback,
  fork,
  tail,
}: Omit<MessageListProps, "variant" | "unreadFrom" | "voiced">) {
  const codeBlockDisclosureState = useRef(new Map<string, boolean>()).current;
  const runningTurnId = live.isStreaming ? live.runningTurnId : null;
  const blockKey = runningTurnId ? `${runningTurnId}:${live.blockIx ?? 0}` : null;
  const persistedTextRows = useMemo(() => indexPersistedTextRows(rows), [rows]);
  const persistedRow = blockKey ? persistedTextRows.get(blockKey) : undefined;
  const nextAnchor = { blockKey, afterRowKey: persistedRow?.key ?? rows.at(-1)?.key ?? null };
  const [anchor, setAnchor] = useState(nextAnchor);
  // A user input cannot relocate an output block already on screen. Only a
  // new block picks a new position. A persisted copy takes over the live text.
  let currentAnchor = anchor;
  if (anchor.blockKey !== blockKey) {
    currentAnchor = nextAnchor;
    setAnchor(nextAnchor);
  }
  const anchorRow = rows.find(
    (row) => row.key === (persistedRow?.key ?? currentAnchor.afterRowKey),
  );
  const runningRow =
    runningTurnId &&
    anchorRow?.kind === "agent" &&
    anchorRow.messages.some((m) => m.turnId === runningTurnId)
      ? anchorRow
      : undefined;
  // A persisted copy of the block takes over from the live text.
  const preview = persistedRow ? { ...live, textStore: EMPTY_LIVE_TEXT } : live;
  const standalone =
    live.isStreaming && !runningRow ? (
      <StandaloneLiveTail
        key={`live:${blockKey}`}
        live={preview}
        actions={actions}
        onOpenLiveTrace={onOpenLiveTrace}
        onOpenSubagentTrace={onOpenSubagentTrace}
        activeTraceTarget={activeTraceTarget}
        subagentIconByName={subagentIconByName}
      />
    ) : null;

  const content = (
    <div className="flex-1">
      <div ref={contentRef} data-chat-transcript className="mx-auto max-w-5xl px-4 pt-4 md:px-6">
        {rows.flatMap((row) => {
          const isRunning = row === runningRow;
          const view = (
            <RowView
              key={row.key}
              row={row}
              live={isRunning ? preview : null}
              actions={actions}
              onOpenLiveTrace={onOpenLiveTrace}
              onOpenStoredTrace={onOpenStoredTrace}
              onOpenSubagentTrace={onOpenSubagentTrace}
              activeTraceTarget={activeTraceTarget}
              subagentIconByName={subagentIconByName}
              feedback={feedback}
              fork={fork}
            />
          );
          const tail = row === anchorRow ? standalone : null;
          // The timeline rail locates its scroll targets by this attribute, and
          // Chat paints the post-jump landing tint on the same wrapper. It goes
          // around the view inside every branch, so share mode cannot strip it.
          // A plain div with no classes adds no box: UserMessage's own `mb-4`
          // still collapses through it, so row rhythm is unchanged.
          // An agent row is addressable by every message id it holds: a reply
          // names the turn by its last message, and a jump finds it by that id.
          const anchorIds =
            row.kind === "user"
              ? row.message.id
              : row.kind === "agent"
                ? row.messages.map((message) => message.id).join(" ")
                : null;
          const anchored = (node: ReactNode, key?: string) =>
            anchorIds ? (
              <div key={key} data-timeline-anchor={anchorIds}>
                {node}
              </div>
            ) : (
              node
            );
          if (!selection) return [anchored(view, row.key), tail];
          const { turnId, sessionId } = rowTurnRef(row);
          if (!turnId || sessionId !== selection.selectableSessionId) {
            // Not selectable (child-session row, or no turn): still dim it so the
            // selection state reads clearly across the whole transcript.
            return [
              <div key={row.key} className="pl-9 opacity-60">
                {anchored(view)}
              </div>,
              tail,
            ];
          }
          return [
            <SelectableRow
              key={row.key}
              selected={selection.selectedTurns.has(turnId)}
              onToggle={() => selection.onToggleTurn(turnId)}
              label={selection.selectedTurns.has(turnId) ? "Deselect message" : "Select message"}
            >
              {anchored(view)}
            </SelectableRow>,
            tail,
          ];
        })}
        {!anchorRow ? standalone : null}
        {tail}
      </div>
    </div>
  );
  return (
    <ChatCodeBlockStateContext.Provider value={codeBlockDisclosureState}>
      {content}
    </ChatCodeBlockStateContext.Provider>
  );
}
