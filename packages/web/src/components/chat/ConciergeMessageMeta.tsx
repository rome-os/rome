import { memo } from "react";
import { CopyMessageButton } from "@/components/chat/CopyMessageButton";
import { ShareMessageButton } from "@/components/chat/ShareMessageButton";
import { TurnFeedbackButtons } from "@/components/chat/TurnFeedbackButtons";
import { PinMessageButton } from "@/components/chat/pin/PinMessageButton";
import { ReplyButton } from "@/components/chat/reply/ReplyButton";
import type { ReplySource } from "@/components/chat/reply/reply-source";
import { formatMessageTimestamp } from "@/lib/message-timestamp";
import { useMessageActions } from "@/components/chat/message-actions";

/**
 * A Concierge bubble's details: when it was sent, a copy button for its text,
 * Reply, Share (the chat's share mode with this message's turn selected), Pin,
 * and for the last bubble of an agent turn, the turn's feedback buttons.
 * Hover devices show them in a toolbar over the bubble with `size` `xs`; touch
 * devices in the row a tap opens under it. `feedbackTurn` is null where there
 * is nothing to rate; `reply` is null where the bubble has no Reply, and then
 * it has no Share or Pin either, since all three name a settled message.
 */
export const ConciergeMessageMeta = memo(function ConciergeMessageMeta({
  copyText,
  createdAt,
  feedbackTurn,
  reply,
  onAct,
  size = "sm",
}: {
  copyText: string;
  createdAt: string;
  feedbackTurn: { sessionId: string; turnId: string } | null;
  reply: ReplySource | null;
  /** Called after Reply or Pin acts, so the row holding the button can close. */
  onAct?: () => void;
  size?: "xs" | "sm";
}) {
  const showActions = useMessageActions();
  const timestamp = formatMessageTimestamp(createdAt);
  if (!showActions) return null;
  if (!copyText && !feedbackTurn && !timestamp && !reply) return null;
  return (
    // The buttons wrap as one group, so a row too narrow for the time and
    // all of them puts the time on its own line rather than breaking it.
    <div className="flex flex-wrap items-center">
      {timestamp ? (
        <time
          dateTime={createdAt}
          className="px-2 text-aux whitespace-nowrap text-muted-foreground"
        >
          {timestamp}
        </time>
      ) : null}
      <div className="flex items-center">
        {copyText ? <CopyMessageButton text={copyText} size={size} /> : null}
        {reply ? <ReplyButton source={reply} onReply={onAct} size={size} /> : null}
        {reply ? <ShareMessageButton messageId={reply.messageId} turn={reply} size={size} /> : null}
        {reply ? <PinMessageButton source={reply} onPin={onAct} size={size} /> : null}
        {feedbackTurn ? (
          <TurnFeedbackButtons
            key={`${feedbackTurn.sessionId}:${feedbackTurn.turnId}`}
            sessionId={feedbackTurn.sessionId}
            turnId={feedbackTurn.turnId}
            size={size}
          />
        ) : null}
      </div>
    </div>
  );
});
