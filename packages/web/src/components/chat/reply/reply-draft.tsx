import type { CommentPart } from "@rome/api-types/chat";
import { currentAuthEpoch, loadChatDraft, saveChatDraft } from "@/lib/chat-draft-storage";
import { randomUUID } from "@/lib/random-uuid";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

/** The message a draft replies to, as the chip and the optimistic bubble show it. */
export interface ReplyTarget {
  messageId: string;
  author: "guardian" | "agent" | "automated";
  name?: string;
  /** The selected snippet, or the text of the one bubble replied to in a message of several. Sent as `replyQuote`. Absent when the whole message is quoted. */
  quote?: string;
  /** What the chip and the optimistic bubble show: the quote, or the message's text. */
  preview: string;
}

/** One quote of a comment the draft holds: the part of one message selected. */
export interface DraftQuote {
  messageId: string;
  author: ReplyTarget["author"];
  name?: string;
  /** The selected text, sent as the quote. */
  quote: string;
}

/** The app page beside the chat that a comment's text was selected on. */
export interface AppQuoteSource {
  appId: string;
  /** The app's name, as its tab shows it. */
  name: string;
  /** The page's address, `/apps/<appId>/<route>?<params>`. */
  page: string;
}

/** The file beside the chat that a comment's text was selected in. */
export interface FileQuoteSource {
  /** The file's address as a chat links it: `/projects/<path>` or `/memory/<path>`. */
  path: string;
  /** The file's name, as its preview shows it. */
  name: string;
  /** The lines of the file the selection was written on, 1-based, when the preview tells them. */
  lines?: { start: number; end: number };
  /** The quote is the file's text as it is, such as code, and keeps its spacing. */
  code?: boolean;
}

/** The picture a comment is about, by the address it loads from, its original's where one is known. */
export interface PictureQuoteSource {
  src: string;
}

/**
 * A comment the composer holds until the message sends
 * (docs/domains/chats.md#comment): what the guardian selected, one quote per
 * message, and their note about it.
 */
export interface DraftComment {
  id: string;
  quotes: DraftQuote[];
  note: string;
  /**
   * Set when the text was selected on an app's page beside the chat. Such a
   * comment quotes no message: its one quote has an empty `messageId`, and it
   * is sent as part of the message's text.
   */
  app?: AppQuoteSource;
  /** Set, in place of `app`, when the text was selected in a file's preview beside the chat. */
  file?: FileQuoteSource;
  /**
   * Set when the comment is on a picture, wherever it was: its one quote is
   * the picture's name. It is sent as part of the message's text, with the
   * picture attached.
   */
  picture?: PictureQuoteSource;
}

/**
 * The reply and the comments a chat's composer holds, and the transcript's hooks for them. A
 * surface without a provider (a shared chat, a read-only viewer) offers no
 * Reply.
 */
export interface ReplyDraft {
  /** The session the composer sends to. Only its messages can be replied to. */
  sessionId: string | null;
  /** The message the reply quotes. */
  target: ReplyTarget | null;
  /** Picks the reply and opens the reply bar with its quote. With `quiet` the composer does not take focus. */
  set: (target: ReplyTarget, options?: { quiet?: boolean }) => void;
  /** Drops the reply and the comments, as a send does. Answers the draft's change count after it, for `restore`. */
  clear: () => number;
  /** Drops the reply alone, as Escape does. */
  dropReply: () => void;
  /**
   * Drops what a send carried once it went through: those comments, and the
   * reply if it is still the one sent. Any added while it was sending stay,
   * as a send with attachments keeps the draft until the server takes it.
   */
  clearSent?: (target: ReplyTarget | undefined, comments: DraftComment[]) => void;
  /**
   * Puts a reply and comments back after a failed send. The comments always
   * come back, ahead of any added since, unless another chat opened. With
   * `since`, the count `clear` answered when the send cleared the draft, the
   * reply comes back only when nothing changed the draft since: a reply
   * picked, or picked and dropped again, meanwhile stays as the guardian left
   * it. Without it, only when nothing is picked.
   */
  restore: (target: ReplyTarget | undefined, since?: number, comments?: DraftComment[]) => void;
  /** The comments the next message sends, in the order they were added. */
  comments?: DraftComment[];
  /** Adds a comment after the others and focuses the composer, so Enter sends it. */
  addComment?: (comment: Omit<DraftComment, "id">) => void;
  /** Changes a comment's note. */
  editComment?: (id: string, note: string) => void;
  /** Drops one comment. */
  removeComment?: (id: string) => void;
  /**
   * What pressing a quote does. `messageId` is the message quoted and `from`
   * the one that carries the quote. Absent, as in a chain in focus, the quote
   * is plain text.
   */
  jump?: (messageId: string, from: string) => void;
  /** What the reply bar's × does. Defaults to `clear`. */
  dismiss?: () => void;
  /** Scrolls the chat to a message, as a comment's preview goes to what it quotes. */
  show?: (messageId: string) => void;
  /** Shows an app's tab beside the chat, as a comment's preview goes to the app it quotes. */
  showApp?: (appId: string) => void;
  /** Opens a file beside the chat, by its `/projects/…` or `/memory/…` path, as a comment's preview goes to the file it quotes. */
  showFile?: (path: string) => void;
}

/** The form fields that carry a reply to the server. */
export function replyFormFields(target: ReplyTarget): Record<string, string> {
  return {
    replyToMessageId: target.messageId,
    ...(target.quote ? { replyQuote: target.quote } : {}),
  };
}

/** The form field that carries comments to the server, as `CommentRequest`s. */
export function commentFormField(comments: DraftComment[]): string {
  return JSON.stringify(
    comments.map((comment) => ({
      note: comment.note,
      quotes: comment.quotes.map(({ messageId, quote }) => ({ messageId, quote })),
    })),
  );
}

/** The `comment` parts a sending message shows until the server's snapshot replaces them. */
export function commentParts(comments: DraftComment[]): CommentPart[] {
  return comments.map((comment) => ({
    type: "comment",
    note: comment.note,
    quotes: comment.quotes.map(({ quote, ...rest }) => ({ ...rest, text: quote })),
  }));
}

/** Whether a send carries files: its attachments, or the pictures its comments are about. */
export function carriesFiles(uploads: readonly unknown[], comments: DraftComment[] = []): boolean {
  return uploads.length > 0 || comments.some((comment) => comment.picture);
}

const NO_COMMENTS: DraftComment[] = [];

const ReplyDraftContext = createContext<ReplyDraft | null>(null);

export const ReplyDraftProvider = ReplyDraftContext.Provider;

export function useReplyDraft(): ReplyDraft | null {
  return useContext(ReplyDraftContext);
}

/** The reply and the comments kept in `chatId`'s draft. */
function stored(chatId: string | undefined) {
  const draft = chatId ? loadChatDraft(chatId) : null;
  return { chatId, target: draft?.reply ?? null, comments: draft?.comments ?? NO_COMMENTS };
}

/**
 * The draft state for one composer. The reply and the comments are part of
 * `chatId`'s draft, so they are there again when the chat opens again.
 * Picking a reply or adding a comment focuses the composer through `focusComposer`.
 */
export function useReplyDraftState({
  chatId,
  sessionId,
  jump,
  show,
  showApp,
  showFile,
  onDismiss,
  focusComposer,
}: {
  chatId: string | undefined;
  sessionId: string | null;
  jump: (messageId: string, from: string) => void;
  show?: (messageId: string) => void;
  showApp?: (appId: string) => void;
  showFile?: (path: string) => void;
  /** Runs after the reply bar's × drops the reply. */
  onDismiss?: () => void;
  focusComposer: () => void;
}): ReplyDraft {
  const [authEpoch] = useState(currentAuthEpoch);
  // The reply and comments with the chat they belong to, so a new `chatId`
  // never saves the last chat's as its own.
  const [held, setHeld] = useState(() => stored(chatId));
  if (held.chatId !== chatId) setHeld(stored(chatId));
  const current = held.chatId === chatId ? held : stored(chatId);
  const { target, comments } = current;
  const setTarget = useCallback(
    (next: ReplyTarget | null | ((current: ReplyTarget | null) => ReplyTarget | null)) =>
      setHeld((held) => ({
        ...held,
        target: typeof next === "function" ? next(held.target) : next,
      })),
    [],
  );
  const changeComments = useCallback(
    (next: DraftComment[] | ((current: DraftComment[]) => DraftComment[])) =>
      setHeld((held) => ({
        ...held,
        comments: typeof next === "function" ? next(held.comments) : next,
      })),
    [],
  );
  useEffect(() => {
    if (held.chatId)
      saveChatDraft(held.chatId, { reply: held.target, comments: held.comments }, authEpoch);
  }, [held, authEpoch]);
  const focusRef = useRef(focusComposer);
  focusRef.current = focusComposer;
  // Counts every change to the draft, so a late restore can tell whether the
  // guardian changed it after the send.
  const changes = useRef(0);

  // Which chat the composer is in, counted, and the one the last send cleared.
  const chat = useRef(0);
  const chatAtClear = useRef(0);
  const shownChat = useRef(chatId);
  if (shownChat.current !== chatId) {
    shownChat.current = chatId;
    chat.current += 1;
    changes.current += 1;
  }

  const focus = useCallback(() => requestAnimationFrame(() => focusRef.current()), []);
  const set = useCallback(
    (next: ReplyTarget, options?: { quiet?: boolean }) => {
      changes.current += 1;
      setTarget(next);
      if (!options?.quiet) focus();
    },
    [focus, setTarget],
  );
  const dropReply = useCallback(() => {
    changes.current += 1;
    setTarget(null);
  }, [setTarget]);
  const clear = useCallback(() => {
    dropReply();
    changeComments(NO_COMMENTS);
    chatAtClear.current = chat.current;
    return changes.current;
  }, [dropReply, changeComments]);
  const clearSent = useCallback(
    (sent: ReplyTarget | undefined, comments: DraftComment[]) => {
      changes.current += 1;
      if (sent) setTarget((current) => (current === sent ? null : current));
      // By the object sent, not its id: a note edited meanwhile was not sent.
      changeComments((current) => current.filter((comment) => !comments.includes(comment)));
    },
    [setTarget, changeComments],
  );
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const dismiss = useCallback(() => {
    dropReply();
    dismissRef.current?.();
  }, [dropReply]);
  const restore = useCallback(
    (next: ReplyTarget | undefined, since?: number, sent?: DraftComment[]) => {
      // The comments come back whatever changed meanwhile, ahead of any added
      // since, unless another chat is open now.
      if (sent?.length && chatAtClear.current === chat.current) {
        changeComments((current) => [
          ...sent,
          ...current.filter((comment) => !sent.some((back) => back.id === comment.id)),
        ]);
      }
      if (since !== undefined && since !== changes.current) return;
      changes.current += 1;
      if (next) setTarget((current) => current ?? next);
    },
    [setTarget, changeComments],
  );
  const addComment = useCallback(
    (comment: Omit<DraftComment, "id">) => {
      changes.current += 1;
      changeComments((current) => [...current, { ...comment, id: randomUUID() }]);
      focus();
    },
    [focus, changeComments],
  );
  const editComment = useCallback(
    (id: string, note: string) => {
      changes.current += 1;
      changeComments((current) =>
        current.map((comment) => (comment.id === id ? { ...comment, note } : comment)),
      );
    },
    [changeComments],
  );
  const removeComment = useCallback(
    (id: string) => {
      changes.current += 1;
      changeComments((current) => current.filter((comment) => comment.id !== id));
    },
    [changeComments],
  );

  return useMemo(
    () => ({
      sessionId,
      target,
      set,
      clear,
      dropReply,
      clearSent,
      restore,
      jump,
      dismiss,
      show,
      showApp,
      showFile,
      comments,
      addComment,
      editComment,
      removeComment,
    }),
    [
      sessionId,
      target,
      set,
      clear,
      dropReply,
      clearSent,
      restore,
      jump,
      dismiss,
      show,
      showApp,
      showFile,
      comments,
      addComment,
      editComment,
      removeComment,
    ],
  );
}
