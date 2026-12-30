import { quoteIsPartOf } from "@rome/api-types/chat";
import { useCallback, useEffect, useRef } from "react";
import type { DraftQuote } from "./reply-draft";
import type { ReplySource } from "./reply-source";

// The elements whose text a comment can quote, each with the message it
// shows. A selection is matched against them when Ask Rome reads it.
interface Scope {
  source: ReplySource;
  /** Only the answer text in it is quoted (`data-quote-text`). */
  answerOnly: boolean;
}
const scopes = new WeakMap<Element, Scope>();
const SCOPE_ATTR = "data-quote-scope";

/**
 * Marks the element that shows `source`'s text, so a selection in it can be
 * quoted by a comment (docs/domains/chats.md#comment). Answers the ref callback
 * to put on that element. A null source marks nothing. Marking renders nothing
 * again, so a long transcript draws each bubble once. With `answerOnly`, only
 * the element's answer text is quoted: an agent turn's narration, tools and
 * cards are left out.
 */
export function useQuoteScope(
  source: ReplySource | null,
  { answerOnly = false }: { answerOnly?: boolean } = {},
): (element: Element | null) => void {
  const scope = source ? { source, answerOnly } : null;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const elementRef = useRef<Element | null>(null);
  useEffect(() => {
    const element = elementRef.current;
    if (element) mark(element, source ? { source, answerOnly } : null);
  }, [source, answerOnly]);
  return useCallback((element: Element | null) => {
    const previous = elementRef.current;
    if (previous && previous !== element) mark(previous, null);
    elementRef.current = element;
    if (element) mark(element, scopeRef.current);
  }, []);
}

function mark(element: Element, scope: Scope | null) {
  if (scope) {
    scopes.set(element, scope);
    element.setAttribute(SCOPE_ATTR, "");
  } else {
    scopes.delete(element);
    element.removeAttribute(SCOPE_ATTR);
  }
}

/** The message `element` is part of, as a comment's quote names it; empty when it is in none. */
export function quotedMessageOf(element: Element): Partial<DraftQuote> {
  const scoped = element.closest(`[${SCOPE_ATTR}]`);
  const source = scoped && scopes.get(scoped)?.source;
  if (source) {
    const { messageId, author, name } = source;
    return { messageId, author, ...(name ? { name } : {}) };
  }
  // A message's files are outside its text.
  const anchor = element.closest<HTMLElement>("[data-timeline-anchor]")?.dataset.timelineAnchor;
  return anchor ? { messageId: anchor.split(" ")[0] } : {};
}

// What a quote leaves out: controls, icons, and what a bubble shows that is
// not its message's text, such as the quote it carries (`data-quote-skip`),
// its toolbar with the time, and its reaction.
// A code block's hidden header repeats its language, which shows only in its toggle.
const SKIPPED =
  'button, svg, .sr-only, [aria-hidden="true"], [data-quote-skip], [data-bubble-toolbar], [data-reaction], [data-streamdown="code-block-header"]';
const BLOCK = /^(?:P|DIV|LI|H[1-6]|PRE|BLOCKQUOTE|TR|UL|OL|TABLE|SECTION|BR|HR)$/;
const CELL = /^(?:TD|TH)$/;
const ANSWER = "data-quote-text";

/**
 * The text of `range` as it reads, one line per block and a space between
 * table cells, without what {@link SKIPPED} names. With `answerOnly`, only
 * text inside an answer (`data-quote-text`) counts.
 */
export function rangeText(range: Range, answerOnly = false): string {
  const fragment = range.cloneContents();
  for (const node of fragment.querySelectorAll(SKIPPED)) node.remove();
  // A selection that starts inside an answer clones none of its wrapper.
  // By node type, not `instanceof`: a frame's nodes are of its own window.
  const common = range.commonAncestorContainer;
  const start = common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
  let text = "";
  // The element a node sits in, as the page has it: a selection inside one
  // `code` clones its lines without it.
  const walk = (node: Node, inAnswer: boolean, parentTag: string | undefined) => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (inAnswer || !answerOnly) text += node.nodeValue ?? "";
      return;
    }
    const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : null;
    // A highlighted code block draws each line as a span of its `code`.
    const block = element !== null && (BLOCK.test(element.tagName) || parentTag === "CODE");
    const cell = element !== null && CELL.test(element.tagName);
    if (block) text += "\n";
    if (cell) text += " ";
    for (const child of node.childNodes) {
      walk(child, inAnswer || !!element?.hasAttribute(ANSWER), element?.tagName ?? parentTag);
    }
    if (cell) text += " ";
    if (block) text += "\n";
  };
  walk(fragment, !!start?.closest(`[${ANSWER}]`), start?.tagName);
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
    const scope = scopes.get(element);
    if (!scope || !range.intersectsNode(element)) continue;
    const { source, answerOnly } = scope;
    if (source.sessionId !== sessionId) continue;
    const part = document.createRange();
    part.selectNodeContents(element);
    if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) {
      part.setStart(range.startContainer, range.startOffset);
    }
    if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) {
      part.setEnd(range.endContainer, range.endOffset);
    }
    const quote = rangeText(part, answerOnly);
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
