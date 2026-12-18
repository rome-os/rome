import { CircleAlert, CircleHelp, CircleSlash } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChatBubble } from "@/components/chat/ChatBubble";
import { ElementPickCard } from "@/components/chat/ElementPickCard";
import Markdown from "@/components/chat/ChatMarkdown";
import { parseMessageEntries } from "@/components/chat/entries/parse-entries";
import { QuotedReply } from "@/components/chat/reply/QuotedReply";
import { SentComment } from "@/components/chat/reply/SentComment";
import { UploadFiles } from "@/components/chat/UploadFiles";
import { splitUploadLines } from "@/lib/asset-links";
import type { ChatMessage } from "@/lib/chat-types";
import { takeElementPicks } from "@/lib/element-pick";
import { cn } from "@/lib/utils";

/** The picture Point and Chat sends with a pick (docs/design/point-and-chat.md). */
const PICK_PICTURE = "pick.png";

/**
 * A guardian message with its delivery state: the files sent with it above
 * its text bubble, outside it, then the elements it picked on screen, each a
 * card that holds its picture, then the bubble. The message breathes while
 * the agent has not taken the input in; one that never arrived shows a
 * border, an icon and a title. A screen-reader status line follows it.
 * `own` is false for another person's message, which reads as received and
 * lines up on the start side.
 */
export function UserMessageBubble({
  msg,
  text,
  own,
  className,
  badge,
  bubbleRef,
}: {
  msg: ChatMessage;
  text: string;
  own: boolean;
  /** Width and alignment for the whole message, its files and its bubble. */
  className?: string;
  /** The bubble's element, as Ask Rome marks it for quoting. */
  bubbleRef?: (element: HTMLDivElement | null) => void;
  /** Sits on the bubble's corner, as a reaction does, or for files sent alone on the first file's corner. Pass it, null included, to keep it there. */
  badge?: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const undelivered =
    msg.inputState === "failed" || msg.inputState === "unknown" || msg.inputState === "cancelled";
  const pending =
    msg.inputState === "queued" || msg.inputState === "submitted" || msg.inputState === "accepted";
  const { text: words, uploads: files } = splitUploadLines(text);
  const { text: body, picks } = takeElementPicks(words);
  // The pick's picture goes in its card, not among the files.
  const pickPicture =
    picks.length > 0
      ? files.find((file) => file.kind === "image" && file.label === PICK_PICTURE)
      : undefined;
  const uploads = files.filter((file) => file !== pickPicture);
  const parts = parseMessageEntries(msg);
  const quote = parts.find((part) => part.type === "reply_to");
  const comments = parts.filter((part) => part.type === "comment");
  // Files or picks sent alone have no bubble: the badge and the state icon go to them.
  const hasBubble = Boolean(body) || quote !== undefined || comments.length > 0;
  const statusLabel =
    msg.inputState && msg.inputState !== "consumed" ? t(`inputState.${msg.inputState}`) : undefined;
  const stateIcon =
    msg.inputState === "failed" ? (
      <CircleAlert className="mt-1 size-4 shrink-0 text-destructive" aria-hidden="true" />
    ) : msg.inputState === "unknown" ? (
      <CircleHelp className="mt-1 size-4 shrink-0 text-warning" aria-hidden="true" />
    ) : msg.inputState === "cancelled" ? (
      <CircleSlash className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    ) : null;
  return (
    <>
      <div
        data-user-message
        className={cn(
          "flex min-w-0 max-w-full flex-col gap-1",
          own ? "items-end" : "items-start",
          // A pending message is the normal one, breathing until the agent
          // takes the input in (see `.rome-bubble-pending` in globals.css).
          pending && "rome-bubble-pending",
          className,
        )}
        title={statusLabel}
        aria-busy={pending || undefined}
      >
        {uploads.length > 0 || picks.length > 0 ? (
          <div className="flex min-w-0 max-w-full items-start gap-2">
            {hasBubble ? null : stateIcon}
            {/* Without a bubble the badge goes on the first file, else on the
                picks, which are all one width; it takes no room of its own. */}
            <div
              className={cn(
                "flex min-w-0 max-w-full flex-col gap-1",
                own ? "items-end" : "items-start",
                !hasBubble && uploads.length === 0 && badge !== undefined && "relative",
              )}
            >
              {uploads.length > 0 ? (
                <UploadFiles
                  uploads={uploads}
                  align={own ? "end" : "start"}
                  badge={hasBubble ? undefined : badge}
                />
              ) : null}
              {picks.map((pick, index) => (
                <ElementPickCard
                  key={index}
                  pick={pick}
                  picture={index === 0 ? pickPicture : undefined}
                />
              ))}
              {hasBubble || uploads.length > 0 ? null : badge}
            </div>
          </div>
        ) : null}
        {hasBubble ? (
          // A delivered or pending message is the primary bubble. One that
          // never reached the agent drops to the muted bubble, so its state
          // border and icon read.
          <ChatBubble
            ref={bubbleRef}
            tone={undelivered ? "muted" : own ? "sent" : "received"}
            className={cn(
              "transition-colors motion-reduce:transition-none",
              // The badge is placed against the bubble, and takes no room of its own.
              badge !== undefined && "relative",
              undelivered && "flex items-start gap-2",
              msg.inputState === "cancelled" && "border-dashed border-border bg-transparent",
              msg.inputState === "failed" && "border-destructive/50",
              msg.inputState === "unknown" && "border-warning/50",
            )}
          >
            {stateIcon}
            <div className="min-w-0">
              {quote ? <QuotedReply part={quote} from={msg.id} /> : null}
              {comments.map((comment, index) => (
                <SentComment key={index} part={comment} />
              ))}
              {body ? (
                <Markdown className="min-w-0 text-foreground" compact={false} preserveSoftBreaks>
                  {body}
                </Markdown>
              ) : null}
            </div>
            {badge}
          </ChatBubble>
        ) : null}
      </div>
      <span className="sr-only" role="status">
        {statusLabel}
      </span>
    </>
  );
}
