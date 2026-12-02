import { useEffect, type ReactNode } from "react";
import {
  type DraftComment,
  ReplyDraftProvider,
  type ReplyTarget,
  useReplyDraftState,
} from "./reply-draft";

/** Test host that holds real reply state, as Chat does, optionally starting with a reply picked and comments added. */
export function ReplyDraftHarness({
  initial,
  comments,
  chatId = "chat-1",
  children,
}: {
  initial?: ReplyTarget;
  comments?: Omit<DraftComment, "id">[];
  /** The chat whose draft keeps the reply. */
  chatId?: string;
  children: ReactNode;
}) {
  const draft = useReplyDraftState({
    chatId,
    sessionId: "s1",
    jump: () => {},
    focusComposer: () => {},
  });
  const { set, addComment } = draft;
  useEffect(() => {
    if (initial) set(initial);
  }, [initial, set]);
  useEffect(() => {
    for (const comment of comments ?? []) addComment?.(comment);
  }, [comments, addComment]);
  return <ReplyDraftProvider value={draft}>{children}</ReplyDraftProvider>;
}
