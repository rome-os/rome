import { MessageCircle, Pencil, Reply, Trash2, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { shouldSubmitOnEnter } from "@rome-os/ui/keyboard-submit";
import { CHAT_POPOVER_FIT } from "@/components/chat/chat-overlay";
import { ComposerChip } from "@/components/chat/composer/ComposerChip";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { useCoarsePointer } from "@/hooks/use-coarse-pointer";
import { thumbnailSrc } from "@/lib/asset-links";
import { CommentQuotes } from "./CommentQuotes";
import { fileQuoteLabel } from "./comment-sources";
import { useReplyDraft, type DraftComment } from "./reply-draft";
import { quoteLine } from "./reply-source";

// The chips read as quiet as a new topic chat's working folder chips.
const CHIP_TONE = "text-muted-foreground";

/**
 * The row across the top of a composer with what the next message carries:
 * the reply, as "Reply:" and the first line of what it quotes, and each
 * comment, as a speech bubble and its note, after the app's name for one on an
 * app's page, or the file's name and lines for one in a file. A comment on a
 * picture shows the picture in place of the bubble
 * (docs/domains/chats.md#comment).
 * Each chip's × drops it. Renders nothing when the draft holds neither.
 */
export function ReplyBar() {
  const { t } = useTranslation("chat");
  const draft = useReplyDraft();
  const target = draft?.target;
  const comments = draft?.comments ?? [];
  if (!draft || (!target && comments.length === 0)) return null;
  return (
    <div data-reply-bar className="mb-2 flex min-w-0 flex-wrap gap-1">
      {target ? (
        <ComposerChip
          data-reply-chip
          title={target.preview}
          className={CHIP_TONE}
          icon={<Reply aria-hidden className="size-3.5 shrink-0" strokeWidth={1.75} />}
          prefix={
            target.author === "automated"
              ? `${t("reply.chipPrefix")} ${target.name ?? t("senderAutomation")} ·`
              : t("reply.chipPrefix")
          }
          removeLabel={t("reply.dismiss")}
          onRemove={draft.dismiss ?? draft.dropReply}
        >
          {quoteLine(target.preview)}
        </ComposerChip>
      ) : null}
      {comments.map((comment) => (
        <CommentChip key={comment.id} comment={comment} />
      ))}
    </div>
  );
}

/** A comment's chip. Pressing it previews the comment, where it can be edited, dropped, or closed, and a quote goes to what it quotes. */
function CommentChip({ comment }: { comment: DraftComment }) {
  const { t } = useTranslation("chat");
  const draft = useReplyDraft();
  const coarsePointer = useCoarsePointer();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const label = comment.note || quoteLine(comment.quotes[0]?.quote ?? "");
  const app = comment.app;
  const file = comment.file;
  // Where the quote came from, named ahead of the note.
  const source = app ? app.name : file ? fileQuoteLabel(file) : null;
  // A quote from an app's page goes to the app, one from a project file to the
  // file, and one from the chat to its message. A memory file's stays text,
  // as does a picture's that is in none of them.
  const onQuote = app
    ? draft?.showApp
      ? () => {
          draft.showApp?.(app.appId);
          setOpen(false);
        }
      : undefined
    : file
      ? draft?.showFile && file.path.startsWith("/projects/")
        ? () => {
            draft.showFile?.(file.path);
            setOpen(false);
          }
        : undefined
      : draft?.show && comment.quotes[0]?.messageId
        ? (messageId: string) => {
            draft.show?.(messageId);
            setOpen(false);
          }
        : undefined;
  const save = () => {
    if (editing !== null) draft?.editComment?.(comment.id, editing.trim());
    setEditing(null);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setEditing(null);
      }}
    >
      <ComposerChip
        data-comment-chip
        className={CHIP_TONE}
        icon={
          comment.picture ? (
            <img
              src={thumbnailSrc(comment.picture.src, 160)}
              alt=""
              className="size-4 shrink-0 rounded-4 object-cover"
            />
          ) : (
            <MessageCircle aria-hidden className="size-3.5 shrink-0" strokeWidth={1.75} />
          )
        }
        removeLabel={t("comment.remove")}
        onRemove={() => draft?.removeComment?.(comment.id)}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t("comment.preview", { note: label })}
            className="max-w-full cursor-pointer truncate text-left outline-none focus-visible:underline"
          >
            {/* A comment on an app's page or a file names it, as a reply names an automation. */}
            {source ? <span className="opacity-70">{source} · </span> : null}
            {label}
          </button>
        </PopoverTrigger>
      </ComposerChip>
      <PopoverContent
        side="top"
        align="start"
        // Escape while editing cancels the edit and keeps the preview open.
        onEscapeKeyDown={(event) => {
          if (editing === null) return;
          event.preventDefault();
          setEditing(null);
        }}
        collisionPadding={CHAT_POPOVER_FIT.collisionPadding}
        className={`w-80 gap-2 ${CHAT_POPOVER_FIT.className}`}
        data-comment-preview
      >
        <div className="flex items-start gap-2">
          <CommentQuotes
            quotes={comment.quotes}
            picture={comment.picture}
            lines={3}
            className="flex-1"
            onQuote={onQuote}
            jumpLabel={
              app
                ? t("comment.openApp", { name: app.name })
                : file
                  ? t("comment.openFile", { name: file.name })
                  : undefined
            }
          />
          <IconButton
            size="xs"
            label={t("comment.close")}
            icon={<X />}
            onClick={() => setOpen(false)}
            className="-mt-1 -mr-1 shrink-0 text-muted-foreground hover:text-foreground"
          />
        </div>
        {editing !== null ? (
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <Textarea
              value={editing}
              onChange={(event) => setEditing(event.target.value)}
              onKeyDown={(event) => {
                if (shouldSubmitOnEnter(event, { enterSends: !coarsePointer })) {
                  event.preventDefault();
                  save();
                }
              }}
              rows={2}
              placeholder={t("comment.placeholder")}
              aria-label={t("comment.note")}
              className="min-h-12 text-aux md:text-aux"
              autoFocus
            />
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>
                {t("comment.cancel")}
              </Button>
              <Button type="submit" size="sm">
                {t("comment.save")}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex items-start gap-2">
            <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-ui">
              {comment.note || <span className="text-muted-foreground">{t("comment.noNote")}</span>}
            </p>
            <div className="-mt-1 -mr-1 flex shrink-0 items-center">
              <IconButton
                size="xs"
                label={t("comment.edit")}
                icon={<Pencil />}
                onClick={() => setEditing(comment.note)}
                className="text-muted-foreground hover:text-foreground"
              />
              <IconButton
                size="xs"
                label={t("comment.remove")}
                icon={<Trash2 />}
                onClick={() => draft?.removeComment?.(comment.id)}
                className="text-muted-foreground hover:text-foreground"
              />
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
