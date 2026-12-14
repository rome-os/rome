import { useCallback, useEffect, useState } from "react";
import { AskRomePopover, useAskRome } from "@/components/chat/reply/AskRomePopover";
import {
  APP_ASK_ROME_ADD,
  APP_ASK_ROME_OFF,
  APP_ASK_ROME_ON,
  APP_ASK_ROME_READY,
  appQuoteText,
} from "@/components/chat/reply/app-quote";
import { rangeText } from "@/components/chat/reply/quote-scope";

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

  const read = useCallback(() => {
    const root = appRoot(appId);
    const range = root ? appSelectionRange(root) : null;
    if (!range) return null;
    const quote = appQuoteText(rangeText(range));
    if (!quote) return null;
    return { quotes: [{ messageId: "", author: "guardian" as const, quote }], range };
  }, [appId]);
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
