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
import { rangeText } from "@/components/chat/reply/quote-scope";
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

/**
 * Ask Rome on app `appId`'s page while it shows in a chat's side panel
 * (docs/domains/chats.md#comment). The page is a frame of the panel's app
 * tab: once the tab answers that its chat takes comments, a selection resting
 * in the app offers Ask Rome as the chat does, and Add hands the quote and
 * the note to the tab, which puts them in the chat's composer.
 */
export function AppAskRome({ appId }: { appId: string }) {
  const [on, setOn] = useState(false);

  useEffect(() => {
    const parent = window.parent;
    if (parent === window) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== parent) return;
      const data = event.data as { type?: unknown } | null;
      if (!data || typeof data !== "object") return;
      if (data.type === APP_ASK_ROME_ON) setOn(true);
      else if (data.type === APP_ASK_ROME_OFF) setOn(false);
    };
    window.addEventListener("message", onMessage);
    parent.postMessage({ type: APP_ASK_ROME_READY }, window.location.origin);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const read = useCallback(() => readAppSelection(appId), [appId]);
  const ask = useAskRome(on ? read : null, null);

  return (
    <AskRomePopover
      ask={ask}
      onAdd={(picked, note) =>
        window.parent.postMessage(
          { type: APP_ASK_ROME_ADD, quote: picked.quotes[0]?.quote ?? "", note },
          window.location.origin,
        )
      }
    />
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
  return (
    <AskRomePopover
      ask={ask}
      onAdd={(picked, note) => {
        const page = appPageOf(location);
        return openAppChat(
          appId,
          page,
          appComment({
            quote: picked.quotes[0]?.quote ?? "",
            note,
            app: { appId, name: appName, page },
          }),
        );
      }}
    />
  );
}
