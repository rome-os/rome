import { quoteIsPartOf } from "@rome/api-types/chat";
import { useCallback, useEffect, useRef } from "react";
import type { DraftQuote } from "./reply-draft";
import type { ReplySource } from "./reply-source";

// The elements whose text a comment can quote, each with the message it
// shows. A selection is matched against them when Ask Rome reads it.
const scopes = new WeakMap<Element, ReplySource>();
const SCOPE_ATTR = "data-quote-scope";

/**
 * Marks the element that shows `source`'s text, so a selection in it can be
 * quoted by a comment (docs/domains/chats.md#comment). Answers the ref callback
 * to put on that element. A null source marks nothing. Marking renders nothing
 * again, so a long transcript draws each bubble once.
 */
export function useQuoteScope(source: ReplySource | null): (element: Element | null) => void {
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const elementRef = useRef<Element | null>(null);
  useEffect(() => {
    const element = elementRef.current;
    if (element) mark(element, source);
  }, [source]);
  return useCallback((element: Element | null) => {
    const previous = elementRef.current;
    if (previous && previous !== element) mark(previous, null);
    elementRef.current = element;
    if (element) mark(element, sourceRef.current);
  }, []);
}

function mark(element: Element, source: ReplySource | null) {
  if (source) {
    scopes.set(element, source);
    element.setAttribute(SCOPE_ATTR, "");
  } else {
    scopes.delete(element);
    element.removeAttribute(SCOPE_ATTR);
  }
}

// What a quote leaves out: controls, icons, and what a bubble shows that is
// not its message's text, such as the quote it carries (`data-quote-skip`),
// its toolbar with the time, and its reaction.
const SKIPPED =
  'button, svg, .sr-only, [aria-hidden="true"], [data-quote-skip], [data-bubble-toolbar], [data-reaction]';
const BLOCK = /^(?:P|DIV|LI|H[1-6]|PRE|BLOCKQUOTE|TR|UL|OL|TABLE|SECTION|BR|HR)$/;

/** The text of `range` as it reads, one line per block, without what {@link SKIPPED} names. */
export function rangeText(range: Range): string {
  const fragment = range.cloneContents();
  for (const node of fragment.querySelectorAll(SKIPPED)) node.remove();
  let text = "";
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.nodeValue ?? "";
      return;
    }
    const block = node instanceof Element && BLOCK.test(node.tagName);
    if (block) text += "\n";
    for (const child of node.childNodes) walk(child);
    if (block) text += "\n";
  };
  walk(fragment);
  return text
    .replace(/[ \t]*\n\s*/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/**
 * What the window's selection quotes, one quote per message it touches in
 * `root`, in the order they show. Only messages of `sessionId` count, and a
 * message is left out when what is selected of it is not its text. Null when
 * nothing is quoted.
 */
export function selectionQuotes(
  root: Element,
  sessionId: string | null,
): { quotes: DraftQuote[]; range: Range } | null {
  const selection = window.getSelection();
  if (!sessionId || !selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const quotes: DraftQuote[] = [];
  for (const element of root.querySelectorAll(`[${SCOPE_ATTR}]`)) {
    const source = scopes.get(element);
    if (!source || source.sessionId !== sessionId || !range.intersectsNode(element)) continue;
    const part = document.createRange();
    part.selectNodeContents(element);
    if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) {
      part.setStart(range.startContainer, range.startOffset);
    }
    if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) {
      part.setEnd(range.endContainer, range.endOffset);
    }
    const quote = rangeText(part);
    if (!quote || !quoteIsPartOf(source.text, quote)) continue;
    quotes.push({
      messageId: source.messageId,
      author: source.author,
      ...(source.name ? { name: source.name } : {}),
      quote,
    });
  }
  return quotes.length > 0 ? { quotes, range: range.cloneRange() } : null;
}
