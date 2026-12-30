import { MAX_COMMENT_QUOTES, MAX_COMMENTS } from "@rome/api-types/chat";
import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { VIEWER_PICTURE_ATTR } from "@/lib/reply-pictures";
import { AskRomePopover, useAskRome } from "./AskRomePopover";
import { PictureAskRome } from "./PictureAskRome";
import { ASKS_PICTURES_ATTR } from "./picture-quote";
import { quotedMessageOf, selectionQuotes } from "./quote-scope";
import { useReplyDraft } from "./reply-draft";

/**
 * Ask Rome on text selected in the chat, and on its pictures (docs/domains/chats.md#comment). Once
 * a selection rests on messages of the chat, an Ask Rome button shows above
 * it. Pressing it opens a card with the quotes and a note field, and Add puts
 * the comment into the composer, where it waits for the next send. `root` is
 * the transcript the selection must lie in. A chat that takes no files takes no
 * comment on a picture (`pictures`).
 */
export function AskRomeSelection({
  root,
  pictures = true,
}: {
  root: HTMLElement | null;
  pictures?: boolean;
}) {
  const { t } = useTranslation("chat");
  const draft = useReplyDraft();
  const sessionId = draft?.sessionId ?? null;
  const read = useCallback(
    () => (root ? selectionQuotes(root, sessionId) : null),
    [root, sessionId],
  );
  const ask = useAskRome(root && draft?.addComment ? read : null, root);
  const { picked, close } = ask;

  // Another chat takes its own selections.
  useEffect(() => close(), [sessionId, close]);

  const asksPictures = Boolean(root && draft?.addComment && pictures);
  useEffect(() => {
    if (!root || !asksPictures) return;
    root.setAttribute(ASKS_PICTURES_ATTR, "");
    return () => root.removeAttribute(ASKS_PICTURES_ATTR);
  }, [root, asksPictures]);

  if (!draft?.addComment) return null;
  // Core takes at most so many of each, so a comment past them is not added.
  const refusal =
    picked && picked.quotes.length > MAX_COMMENT_QUOTES
      ? t("comment.tooManyQuotes", { max: MAX_COMMENT_QUOTES })
      : (draft.comments?.length ?? 0) >= MAX_COMMENTS
        ? t("comment.tooManyComments", { max: MAX_COMMENTS })
        : null;

  return (
    <>
      <AskRomePopover
        ask={ask}
        refusal={refusal}
        onAdd={(chosen, note) => draft.addComment?.({ quotes: chosen.quotes, note })}
      />
      {asksPictures ? (
        <PictureAskRome
          key={sessionId}
          within={root}
          quoted={(image) =>
            root?.contains(image) && image.hasAttribute(VIEWER_PICTURE_ATTR)
              ? quotedMessageOf(image)
              : null
          }
          refusal={refusal}
          onAdd={(comment) => draft.addComment?.(comment)}
        />
      ) : null}
    </>
  );
}
