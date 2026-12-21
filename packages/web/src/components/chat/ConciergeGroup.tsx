import { SourceLabel } from "@/components/chat/reply/SourceLabel";
import { QuotedReply } from "@/components/chat/reply/QuotedReply";
import type { ReplyDrawing } from "@/components/chat/reply/reply-drawing";
import { memo, useContext, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChatBubble } from "@/components/chat/ChatBubble";
import Markdown from "@/components/chat/ChatMarkdown";
import { ConciergeBubble } from "@/components/chat/ConciergeBubble";
import { UserMessageBubble } from "@/components/chat/UserMessageBubble";
import { ReactionBadge, useMessageStatus, useReaction } from "@/components/chat/reaction";
import { renderFlatEntries } from "@/components/chat/entries";
import {
  parseMessageEntries,
  withoutExplainedErrors,
} from "@/components/chat/entries/parse-entries";
import type { BlockActions, ShareSelection } from "@/components/chat/MessageList";
import { SelectableRow } from "@/components/chat/SelectableRow";
import { userMessageText } from "@/components/chat/chat-view";
import type { ReplySource } from "@/components/chat/reply/reply-source";
import type { ConciergeEntry, ConciergeItem } from "@/components/chat/concierge-groups";
import { isSettledUserMessage } from "@/components/chat/reply/reply-source";
import type { ArrivalProps } from "@/components/chat/use-bubble-arrivals";
import type { ChatMessage, TranscriptPart } from "@/lib/chat-types";
import { cn } from "@/lib/utils";
import { SenderAvatar } from "@/components/chat/SenderAvatar";
import { ServiceMark } from "@/components/brand-icons/connector-icon";
import { ConnectionChatContext, platformName } from "@/lib/connection-chat";
import type { ConciergeChatConnection } from "@rome/api-types/concierge";
import { Globe } from "lucide-react";

// Room every guardian bubble keeps above it for its reaction, whose badge
// stands 14px above the bubble's top-left corner (reaction.tsx).
// With the group's 8px gap it leaves 10px clear of the message above, its
// shadow included. It is there whether or not a mark shows, so nothing moves
// when one comes or goes.
const GUARDIAN_BUBBLE_GAP = "mt-4";

// The same bubble reparses nothing while the transcript re-renders around it;
// a message's identity changes on every reload, so compare what it shows.
// `own` is false for a message someone said on a chat on a connection's
// platform: it reads as received, on the start side.
const GuardianBubble = memo(
  function GuardianBubble({
    msg,
    arrival,
    own = true,
  }: {
    msg: ChatMessage;
    arrival?: number;
    own?: boolean;
  }) {
    const text = useMemo(() => userMessageText(msg.content), [msg.content]);
    const reaction = useReaction(msg);
    const status = useMessageStatus(msg);
    // The bubble is a direct child of the group, so its width cap is a share
    // of the column, as the agent's is.
    return (
      <ConciergeBubble
        side={own ? "end" : "start"}
        copyText={text}
        createdAt={msg.createdAt}
        feedbackTurn={null}
        // A message of comments alone has no text to quote.
        reply={
          text && isSettledUserMessage(msg)
            ? {
                messageId: msg.id,
                sessionId: msg.sessionId,
                turnId: msg.turnId,
                author: "guardian",
                name: msg.sender?.name ?? undefined,
                text,
              }
            : null
        }
        anchorId={msg.id}
        partOf={msg.id}
        arrival={arrival}
        className={GUARDIAN_BUBBLE_GAP}
      >
        <UserMessageBubble
          msg={msg}
          text={text}
          own={own}
          badge={<ReactionBadge reaction={reaction} status={status} />}
        />
      </ConciergeBubble>
    );
  },
  (prev, next) =>
    prev.msg.id === next.msg.id &&
    prev.msg.content === next.msg.content &&
    prev.msg.inputState === next.msg.inputState &&
    prev.msg.reaction === next.msg.reaction &&
    prev.msg.status === next.msg.status &&
    prev.arrival === next.arrival &&
    prev.own === next.own,
);

// Each `say` call is its own message, so each text part is its own bubble,
// cut with a toggle when it is tall. A forwarded report is a bubble of its own,
// the intro that came with it is the bubble above. A message that replies to
// another shows the quote in its first bubble, unless it sits under what it
// answers. Task chat cards render as they do anywhere.
const AgentEntry = memo(function AgentEntry({
  entry,
  actions,
  rateable,
  arrival,
  quoted: showQuote,
}: {
  entry: ConciergeEntry;
  /** Whether the message shows the quote it carries: it does not sit under what it answers. */
  quoted: boolean;
  actions: BlockActions;
  arrival: ArrivalProps;
  /** Whether the entry's turn is over and feedback is on. */
  rateable: boolean;
}) {
  const { message } = entry;
  // Each part is drawn on its own below, so the card replaces its error here.
  const parts = withoutExplainedErrors(parseMessageEntries(message));
  const quote = parts.find((part) => part.type === "reply_to");
  const lastText = parts.findLastIndex((part) => part.type === "text" && part.content.trim());
  // A quote of this message jumps to its first bubble.
  const firstBubble = parts.findIndex(
    (part) => part.type === "task_chat" || (part.type === "text" && part.content.trim()),
  );
  // A message of several bubbles replies to one bubble's text, not to all of it.
  const bubbles = parts.filter(
    (part) => part.type === "task_chat" || (part.type === "text" && part.content.trim()),
  ).length;
  const replyTo = (text: string): ReplySource => ({
    messageId: message.id,
    sessionId: message.sessionId,
    turnId: message.turnId,
    author: "agent",
    text,
    ...(bubbles > 1 ? { ownBubble: true } : {}),
  });
  return parts.map((part, index) => {
    const key = `${message.id}:${index}`;
    if (part.type === "reply_to") return null;
    // The first bubble of a reply carries its quote on top of its content,
    // unless the reply sits under what it answers or in a run of replies to it.
    const first = quote?.type === "reply_to" && index === firstBubble ? quote : null;
    const quoted = first && showQuote ? <QuotedReply part={first} from={message.id} /> : null;
    if (part.type === "task_chat") {
      // The card is a message of its own, so it takes the same details as a bubble.
      return (
        <ConciergeBubble
          key={key}
          side="start"
          copyText=""
          createdAt={message.createdAt}
          feedbackTurn={null}
          // A card has no text to quote: only a message with text takes a Reply.
          reply={null}
          anchorId={index === firstBubble ? message.id : undefined}
          partOf={message.id}
        >
          {renderFlatEntries([part], {
            ...actions,
            sessionId: message.sessionId,
            turnId: message.turnId ?? undefined,
          })}
        </ConciergeBubble>
      );
    }
    if (part.type !== "text") {
      // The message id tells the Needs you jump which reply a card belongs to.
      return (
        <div key={key} data-chat-card-message={message.id} className="contents">
          {renderFlatEntries([part], {
            ...actions,
            sessionId: message.sessionId,
            messageId: message.id,
            turnId: message.turnId ?? undefined,
          })}
        </div>
      );
    }
    if (!part.content.trim()) return null;
    const long = "format" in part && part.format === "long";
    return (
      <ConciergeBubble
        key={key}
        side="start"
        copyText={part.content}
        createdAt={message.createdAt}
        feedbackTurn={
          rateable && entry.endsTurn && index === lastText && message.turnId
            ? { sessionId: message.sessionId, turnId: message.turnId }
            : null
        }
        reply={replyTo(part.content)}
        anchorId={index === firstBubble ? message.id : undefined}
        partOf={message.id}
      >
        <ChatBubble tone="received" data-concierge-bubble {...arrival(message.id)}>
          {quoted}
          <Markdown className="min-w-0 text-foreground" compact={false} preserveSoftBreaks={!long}>
            {part.content}
          </Markdown>
        </ChatBubble>
      </ConciergeBubble>
    );
  });
});

/**
 * One stretch of messages from a single sender, packed close together. The
 * guardian's bubbles align to the end, the agent's to the start. `typing` is
 * the agent's typing bubble, drawn after its messages.
 *
 * In share mode (`selection`), every bubble carries its turn's checkbox, and a
 * click anywhere on it picks or drops the whole turn, as a common chat's row
 * does. A bubble of no turn, or of another session, is dimmed and not picked.
 *
 * Each message is one box. `data-join` marks one that sits in a run of replies
 * to the same message, which the bubbles draw closer, with tight corners where
 * they meet (`[data-join]` in globals.css).
 */
export const ConciergeGroup = memo(function ConciergeGroup({
  group,
  actions,
  runningTurnId,
  selection,
  feedback,
  arrival,
  typing,
  drawings,
}: {
  group: Extract<ConciergeItem, { kind: "group" }>;
  actions: BlockActions;
  runningTurnId: string | null;
  selection?: ShareSelection;
  feedback: boolean;
  /** Marks the bubbles that arrived while the transcript is open. */
  arrival: ArrivalProps;
  typing: ReactNode;
  /** How the group's messages draw their replies, by message id. */
  drawings?: ReadonlyMap<string, ReplyDrawing>;
}) {
  const { t } = useTranslation("chat");
  const connection = useContext(ConnectionChatContext);
  const first = group.entries[0]?.message.sender;
  // On a chat on a connection, each person who said it on the platform.
  const said = first?.kind === "participant" ? first : undefined;
  return (
    <div
      className={cn(
        // A card keeps no margin of its own here, so the line under it sits as
        // close to it as one under a bubble does.
        "flex flex-col gap-2 [&_[data-chat-card]]:mb-0",
        group.sender === "guardian" ? "items-end" : "items-start",
      )}
    >
      {/* Everyone on the platform is named over their messages, with their
          picture, the team and the reader too. Someone not on the team also
          carries the platform's mark. */}
      {said ? (
        <span
          data-sender-label
          className="-mb-3 flex max-w-full flex-row-reverse items-center gap-2 px-1"
        >
          <SenderAvatar sender={said} size="sm" />
          <span data-participant-name className="min-w-0 truncate text-aux text-muted-foreground">
            {said.name?.trim() || t("senderParticipant")}
          </span>
          {said.team ? null : (
            <OutsideMark
              connection={connection}
              label={t("senderOutside", {
                platform: platformName(connection?.platform) || t("connectionChat.platform"),
              })}
            />
          )}
        </span>
      ) : null}
      {group.entries.map((entry) => {
        const side = group.sender === "guardian" ? "items-end" : "items-start";
        const drawing = drawings?.get(entry.message.id);
        const box = { "data-join": drawing?.join };
        const bubble = (
          <>
            {group.sender !== "agent" ? (
              <GuardianBubble
                key={entry.message.id}
                msg={entry.message}
                own={group.sender === "guardian"}
                arrival={arrival(entry.message.id)["data-arrival"]}
              />
            ) : (
              <AgentEntry
                key={entry.message.id}
                entry={entry}
                actions={actions}
                rateable={feedback && (!runningTurnId || entry.message.turnId !== runningTurnId)}
                arrival={arrival}
                quoted={drawing?.quote ?? false}
              />
            )}
            {entry.source ? <SourceLabel source={entry.source} /> : null}
          </>
        );
        if (!selection) {
          return (
            <div
              key={entry.message.id}
              {...box}
              className={cn("flex w-full flex-col gap-2 empty:hidden", side)}
            >
              {bubble}
            </div>
          );
        }
        const turnId = entry.message.turnId;
        if (!turnId || entry.message.sessionId !== selection.selectableSessionId) {
          return (
            <div
              key={entry.message.id}
              {...box}
              className={cn("flex w-full flex-col gap-2 pl-9 opacity-60", side)}
            >
              {bubble}
            </div>
          );
        }
        const selected = selection.selectedTurns.has(turnId);
        return (
          <div key={entry.message.id} {...box} className="w-full">
            <SelectableRow
              selected={selected}
              onToggle={() => selection.onToggleTurn(turnId)}
              label={selected ? "Deselect message" : "Select message"}
              contentClassName={cn("flex flex-col gap-2", side)}
            >
              {bubble}
            </SelectableRow>
          </div>
        );
      })}
      {group.typing ? typing : null}
    </div>
  );
});

/** Marks a person who said it on the platform and is not on the team: the
 *  platform's mark, in the muted color of the name beside it. */
function OutsideMark({
  connection,
  label,
}: {
  connection: ConciergeChatConnection | undefined;
  label: string;
}) {
  return (
    <span
      data-outside-mark
      title={label}
      className="flex shrink-0 items-center text-subtle-foreground"
    >
      {connection?.markUrl ? (
        <span
          aria-hidden
          className="size-3"
          style={{
            backgroundColor: "currentColor",
            maskImage: `url("${connection.markUrl}")`,
            maskSize: "contain",
            maskRepeat: "no-repeat",
            maskPosition: "center",
          }}
        />
      ) : (
        <ServiceMark
          iconUrl={connection?.iconUrl}
          iconDarkUrl={connection?.iconDarkUrl}
          className="size-3 rounded-4"
          fallback={<Globe aria-hidden className="size-3" />}
        />
      )}
      <span className="sr-only">{label}</span>
    </span>
  );
}
