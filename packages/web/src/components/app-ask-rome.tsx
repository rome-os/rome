import { useCallback, useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  AskRomePopover,
  type AskRomePick,
  useAskRome,
} from "@/components/chat/reply/AskRomePopover";
import {
  APP_ASK_ROME_ADD,
  APP_ASK_ROME_OFF,
  APP_ASK_ROME_ON,
  APP_ASK_ROME_READY,
  appComment,
  appPageOf,
  appQuoteText,
} from "@/components/chat/reply/app-quote";
import { PictureAskRome } from "@/components/chat/reply/PictureAskRome";
import { rangeText } from "@/components/chat/reply/quote-scope";
import type { DraftComment } from "@/components/chat/reply/reply-draft";
import { isPicture } from "@/components/file-ask-rome";
import { useOpenAppChat } from "@/lib/app-chat";

/**
 * The range selected in `root`, an app's shadow root, or null when nothing in
 * it is selected. A selection in a shadow tree reads through
 * `getComposedRanges` where the browser has it.
 */
export function appSelectionRange(root: ShadowRoot): Range | null {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  let range: Range;
  if (typeof selection.getComposedRanges === "function") {
    let composed: StaticRange | undefined;
    try {
      composed = selection.getComposedRanges({ shadowRoots: [root] })[0];
    } catch {
      // Safari 17 takes the shadow roots as arguments.
      composed = (selection.getComposedRanges as (...roots: ShadowRoot[]) => StaticRange[])(
        root,
      )[0];
    }
    if (!composed || composed.collapsed) return null;
    range = document.createRange();
    range.setStart(composed.startContainer, composed.startOffset);
    range.setEnd(composed.endContainer, composed.endOffset);
  } else {
    range = selection.getRangeAt(0).cloneRange();
  }
  if (range.collapsed || !root.contains(range.startContainer) || !root.contains(range.endContainer))
    return null;
  return range;
}

/** The shadow root app `appId` is mounted in on this page. */
function appRoot(appId: string): ShadowRoot | null {
  for (const host of document.querySelectorAll("[data-app-id]")) {
    if (host.getAttribute("data-app-id") === appId) return host.shadowRoot;
  }
  return null;
}

/** Reads what is selected in app `appId` on this page, as Ask Rome quotes it. */
function readAppSelection(appId: string): AskRomePick | null {
  const root = appRoot(appId);
  const range = root ? appSelectionRange(root) : null;
  if (!range) return null;
  const quote = appQuoteText(rangeText(range));
  if (!quote) return null;
  return { quotes: [{ messageId: "", author: "guardian" as const, quote }], range };
}

/** What a comment on `image` names, or null for one app `appId` does not show. */
function appPicture(appId: string, image: HTMLImageElement) {
  return image.getRootNode() === appRoot(appId) && isPicture(image) ? {} : null;
}

/**
 * Ask Rome on app `appId`'s page while it shows in a chat's side panel
 * (docs/domains/chats.md#comment). The page is a frame of the panel's app
 * tab: once the tab answers that its chat takes comments, a selection resting
 * in the app offers Ask Rome as the chat does, and Add hands the quote and
 * the note to the tab, which puts them in the chat's composer.
 */
export function AppAskRome({ appId }: { appId: string }) {
  const [takes, setTakes] = useState<"none" | "text" | "all">("none");

  useEffect(() => {
    const parent = window.parent;
    if (parent === window) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== parent) return;
      const data = event.data as { type?: unknown; textOnly?: unknown } | null;
      if (!data || typeof data !== "object") return;
      if (data.type === APP_ASK_ROME_ON) setTakes(data.textOnly ? "text" : "all");
      else if (data.type === APP_ASK_ROME_OFF) setTakes("none");
    };
    window.addEventListener("message", onMessage);
    parent.postMessage({ type: APP_ASK_ROME_READY }, window.location.origin);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const read = useCallback(() => readAppSelection(appId), [appId]);
  const ask = useAskRome(takes === "none" ? null : read, null);
  const add = (comment: { quotes: { quote: string }[]; note: string; picture?: object }) =>
    window.parent.postMessage(
      {
        type: APP_ASK_ROME_ADD,
        quote: comment.quotes[0]?.quote ?? "",
        note: comment.note,
        ...(comment.picture ? { picture: comment.picture } : {}),
      },
      window.location.origin,
    );

  return (
    <>
      <AskRomePopover ask={ask} onAdd={({ quotes }, note) => add({ quotes, note })} />
      {takes === "all" ? (
        <PictureAskRome quoted={(image) => appPicture(appId, image)} onAdd={add} />
      ) : null}
    </>
  );
}

/**
 * Ask Rome on app `appId`'s own page, where its chat button is
 * (docs/domains/chats.md#comment). Add opens the app's app main chat, as the
 * chat button does, with the app beside it at this page and the comment in
 * the chat's composer. The chat is not sent to: the owner sends it. When the
 * chat cannot be opened, the card stays with the note.
 */
export function AppPageAskRome({ appId, appName }: { appId: string; appName: string }) {
  const location = useLocation();
  const openAppChat = useOpenAppChat();
  const read = useCallback(() => readAppSelection(appId), [appId]);
  const ask = useAskRome(read, null);
  const add = (comment: Pick<DraftComment, "quotes" | "note" | "picture">) => {
    const page = appPageOf(location);
    return openAppChat(
      appId,
      page,
      appComment({
        quote: comment.quotes[0]?.quote ?? "",
        note: comment.note,
        app: { appId, name: appName, page },
        picture: comment.picture,
      }),
    );
  };
  return (
    <>
      <AskRomePopover ask={ask} onAdd={({ quotes }, note) => add({ quotes, note })} />
      <PictureAskRome quoted={(image) => appPicture(appId, image)} onAdd={add} />
    </>
  );
}
