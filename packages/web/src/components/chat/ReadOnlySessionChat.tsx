// A session's messages, read only: what the sessions explorer shows of any
// session, and what the dashboard shows of a chat on a connection, which its
// people speak in on their platform (docs/domains/chats.md#chat-on-a-connection).
import { useCallback, useEffect, useMemo, useState } from "react";
import type { TraceSegment, TraceSnapshot } from "@rome/api-types/trace-segments";
import {
  TraceDrawer,
  traceDrawerContentInsetClass,
  type TraceDrawerTarget,
} from "@/components/agent-trace/TraceDrawer";
import { renderFlatEntries, renderSingleEntry } from "@/components/chat/entries";
import { buildChatView, buildRows, type AgentIdentity } from "@/components/chat/chat-view";
import { MessageList, type BlockActions } from "@/components/chat/MessageList";
import {
  READ_ONLY_WIDGET_HOST,
  WidgetHostContext,
} from "@/components/chat/entries/widget-ui/turn-fields";
import { TooltipProvider } from "@/components/ui/tooltip";
import { staticLiveText } from "@/hooks/live-text";
import { listSessionTurns, openTurnStream } from "@/lib/chat-api";
import { parseSSEEvents } from "@/lib/chat-sse";
import type { ChatMessage } from "@/lib/chat-types";

const NO_OP = () => {};

/** A turn a session runs now, as its stream has told it so far. */
export interface LiveSessionTurn {
  turnId: string;
  snapshot: TraceSnapshot;
  text: string;
}

/**
 * The turn session `sessionId` runs now, while `active`: found once it is
 * active, followed on its stream, and its end reads the messages again with
 * `reloadMessages`. Null while none runs. A failure to follow it is told to
 * `onError`.
 */
export function useLiveSessionTurn(
  sessionId: string,
  active: boolean,
  reloadMessages: () => Promise<void>,
  onError: (message: string) => void,
): LiveSessionTurn | null {
  const [liveTurn, setLiveTurn] = useState<LiveSessionTurn | null>(null);
  useEffect(() => {
    if (!active) {
      setLiveTurn(null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    void (async () => {
      const turns = await listSessionTurns(sessionId);
      // A turn is reported `queued` until it becomes the session's current
      // turn. It is already accepted and its stream is already addressable, so
      // skipping it would leave an answer running with nothing rendering it.
      const active =
        turns?.find((turn) => turn.status === "running") ??
        turns?.find((turn) => turn.status === "queued");
      if (!active || cancelled) {
        // The turn may have completed between the initial message snapshot and
        // this active-turn lookup. Refresh once to close that race instead of
        // leaving the detail view stale until a full page reload.
        if (!cancelled) {
          await reloadMessages();
        }
        return;
      }
      const segments: TraceSegment[] = [];
      const indexById = new Map<string, number>();
      let summary: TraceSnapshot["summary"] = {
        distinctApps: [],
        totalSteps: 0,
        invocationCounts: {},
      };
      let text = "";
      // The stream is opened under `active.turnId`; the transcript knows a
      // backend turn by its `agentTurnId`, which the listing may already carry
      // or the stream may report after attaching.
      let runningTurnId = active.agentTurnId ?? active.turnId;
      const publish = () => {
        if (!cancelled) {
          setLiveTurn({
            turnId: runningTurnId,
            snapshot: { segments: segments.slice(), summary },
            text,
          });
        }
      };
      publish();
      const response = await openTurnStream(active.turnId, controller.signal);
      if (!response.ok || !response.body) {
        // The turn is accepted and running; only the attach failed. Refresh so
        // the reply still lands once the turn finishes.
        if (!cancelled) {
          setLiveTurn(null);
          await reloadMessages();
        }
        return;
      }
      if (cancelled) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finished = false;
      while (!finished && !cancelled) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const boundary = buffer.lastIndexOf("\n\n");
        if (boundary < 0) continue;
        const complete = buffer.slice(0, boundary + 2);
        buffer = buffer.slice(boundary + 2);
        for (const event of parseSSEEvents(complete)) {
          if (event.event === "segment_upsert") {
            const segment = JSON.parse(event.data) as TraceSegment;
            const existing = indexById.get(segment.id);
            if (existing === undefined) {
              indexById.set(segment.id, segments.length);
              segments.push(segment);
            } else {
              segments[existing] = segment;
            }
            publish();
          } else if (event.event === "summary_update") {
            summary = JSON.parse(event.data) as TraceSnapshot["summary"];
            publish();
          } else if (event.event === "assistant_text") {
            const payload = JSON.parse(event.data) as { text?: string };
            text = payload.text ?? "";
            publish();
          } else if (event.event === "turn_id") {
            const payload = JSON.parse(event.data) as { turnId?: string };
            if (payload.turnId) runningTurnId = payload.turnId;
            publish();
          } else if (event.event === "done" || event.event === "stream_error") {
            finished = true;
          }
        }
      }
      if (!cancelled) {
        await reloadMessages();
        setLiveTurn(null);
      }
    })().catch((err) => {
      if (!cancelled && (err as { name?: string }).name !== "AbortError") {
        onError(err instanceof Error ? err.message : "Failed to attach to live turn");
      }
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [reloadMessages, active, sessionId, onError]);
  return liveTurn;
}

export function ReadOnlySessionChat({
  sessionId,
  identity,
  messages,
  liveTurn,
}: {
  sessionId: string;
  /** How the session's own messages are drawn. */
  identity: AgentIdentity;
  messages: ChatMessage[];
  liveTurn: LiveSessionTurn | null;
}) {
  const [traceDrawerTarget, setTraceDrawerTarget] = useState<TraceDrawerTarget | null>(null);
  const messagesBySession = useMemo(() => {
    const map = new Map<string, ChatMessage[]>();
    for (const message of messages) {
      const list = map.get(message.sessionId);
      if (list) list.push(message);
      else map.set(message.sessionId, [message]);
    }
    return map;
  }, [messages]);
  const view = useMemo(
    () => buildChatView(messagesBySession, sessionId, identity),
    [identity, messagesBySession, sessionId],
  );
  const rows = useMemo(
    () =>
      buildRows(view.displayMessages, view.identityBySession, identity, {
        runningTurnId: liveTurn?.turnId ?? null,
        isStreaming: liveTurn !== null,
      }),
    [identity, liveTurn, view],
  );
  const liveText = liveTurn?.text ?? "";
  const liveTextStore = useMemo(() => staticLiveText(liveText), [liveText]);
  const actions = useMemo<BlockActions>(
    () => ({
      onApprovalResolved: NO_OP,
      onSubmitAppComponent: NO_OP,
      onDismissAppComponent: NO_OP,
      interactionResults: view.interactionResults,
    }),
    [view.interactionResults],
  );
  const loadStoredTrace = useCallback(
    async (
      messageId: string,
      includeSubagentUsage: boolean,
    ): Promise<TraceSnapshot | "archived" | null> => {
      const params = new URLSearchParams({
        includeSubagentUsage: String(includeSubagentUsage),
      });
      const res = await fetch(
        `/api/sessions/messages/${encodeURIComponent(messageId)}/content?${params}`,
        { credentials: "include" },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { trace: TraceSnapshot | null; traceArchived?: boolean };
      return data.traceArchived ? "archived" : data.trace;
    },
    [],
  );

  const drawerTarget =
    traceDrawerTarget?.kind === "live" && liveTurn
      ? {
          kind: "live" as const,
          sessionId: sessionId,
          turnId: liveTurn.turnId,
          summary: liveTurn.snapshot.summary,
          segments: liveTurn.snapshot.segments,
          streaming: true,
        }
      : traceDrawerTarget;

  return (
    <WidgetHostContext.Provider value={READ_ONLY_WIDGET_HOST}>
      <TooltipProvider delayDuration={150}>
        <div className="@container/chat relative flex min-h-0 flex-1 overflow-hidden">
          <div
            className={`relative flex min-h-0 min-w-0 flex-1 flex-col @5xl/chat:transition-[width] @5xl/chat:duration-200 @5xl/chat:ease-out ${traceDrawerContentInsetClass(
              traceDrawerTarget !== null,
              false,
            )}`}
          >
            <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-y-contain pb-safe">
              <MessageList
                rows={rows}
                live={{
                  isStreaming: liveTurn !== null,
                  runningTurnId: liveTurn?.turnId ?? null,
                  snapshot: liveTurn?.snapshot ?? null,
                  textStore: liveTextStore,
                  identity,
                }}
                contentRef={NO_OP}
                onOpenLiveTrace={() => {
                  if (!liveTurn) return;
                  setTraceDrawerTarget({
                    kind: "live",
                    sessionId: sessionId,
                    turnId: liveTurn.turnId,
                    summary: liveTurn.snapshot.summary,
                    segments: liveTurn.snapshot.segments,
                    streaming: true,
                  });
                }}
                onOpenStoredTrace={setTraceDrawerTarget}
                actions={actions}
              />
            </div>
          </div>
          <TraceDrawer
            target={drawerTarget}
            onClose={() => setTraceDrawerTarget(null)}
            loadStoredTrace={loadStoredTrace}
            allowSubagentUsage
            readOnly
            renderInlineBlock={(block, key) =>
              renderSingleEntry(block, key, {
                onApprovalResolved: NO_OP,
                compact: true,
              })
            }
            renderRunBlocks={(blocks, live) =>
              renderFlatEntries(blocks, {
                onApprovalResolved: NO_OP,
                compact: true,
                live,
              })
            }
          />
        </div>
      </TooltipProvider>
    </WidgetHostContext.Provider>
  );
}

