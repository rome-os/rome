import type { OnMount } from "@monaco-editor/react";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useRef } from "react";
import {
  type AskRomeEvents,
  type AskRomePick,
  AskRomePopover,
  useAskRome,
} from "@/components/chat/reply/AskRomePopover";
import { type AskRomeComment, fileQuoteText } from "@/components/chat/reply/comment-sources";
import { PictureAskRome } from "@/components/chat/reply/PictureAskRome";
import { rangeText } from "@/components/chat/reply/quote-scope";
import type { FileQuoteSource } from "@/components/chat/reply/reply-draft";

/*
 * Ask Rome on text selected in a file's preview beside a chat
 * (docs/domains/chats.md#comment): the preview's text, its editor, or the page
 * an HTML file draws. Add puts the comment in the chat's composer, quoting the
 * selection and naming the file and the lines it was written on.
 */

/** Where Ask Rome in a file's preview puts its comment: the chat beside it. */
export interface FileAskRomeTarget {
  add: (comment: AskRomeComment) => void;
  /** The chat takes no files, so a picture offers no Ask Rome. */
  textOnly?: boolean;
}

/**
 * The chat a file's preview is beside, which takes its comments. Absent, as
 * outside a chat or beside one not made yet, a preview offers no Ask Rome.
 */
export const FileAskRomeContext = createContext<FileAskRomeTarget | null>(null);

/** The chat beside this file's preview, or null where none takes comments. */
export function useFileAskRomeTarget(): FileAskRomeTarget | null {
  return useContext(FileAskRomeContext);
}

/**
 * Gives what `children` show a target that, after adding the comment, calls
 * `close`: for a sheet over the chat, so the composer the comment went to
 * shows. Under no target, they get none.
 */
export function ClosingAskRome({ close, children }: { close: () => void; children: ReactNode }) {
  const target = useFileAskRomeTarget();
  const closeRef = useRef(close);
  closeRef.current = close;
  const closing = useMemo<FileAskRomeTarget | null>(
    () =>
      target
        ? {
            ...target,
            add: (comment) => {
              target.add(comment);
              closeRef.current();
            },
          }
        : null,
    [target],
  );
  return <FileAskRomeContext.Provider value={closing}>{children}</FileAskRomeContext.Provider>;
}

/** A file as a comment on it names it: its `/projects/…` or `/memory/…` path, and its name. */
export interface QuotedFile {
  path: string;
  name: string;
}

/**
 * The file at the logical path `path` (`projects/<path>` or `memory/<path>`),
 * as a comment names it; null for any other path, or a root.
 */
export function quotedFileOf(path: string | null | undefined): QuotedFile | null {
  if (!path) return null;
  const clean = path.replace(/^\/+/, "");
  if (!/^(?:projects|memory)\/[^/]/.test(clean)) return null;
  return { path: `/${clean}`, name: clean.split("/").pop() ?? clean };
}

/** A selection in a file's preview: what it quotes, with the file and its lines. */
type FilePick = AskRomePick & { file: FileQuoteSource };

/**
 * The lines `text`, selected from line `first` on, was written on: blank lines
 * at its ends left out, as the quote leaves them.
 */
export function selectedLines(text: string, first: number): { start: number; end: number } {
  const lead = /^(?:[ \t]*\r?\n)*/.exec(text)?.[0] ?? "";
  const start = first + (lead.match(/\n/g)?.length ?? 0);
  const body = text.slice(lead.length).trimEnd();
  return { start, end: start + (body.match(/\n/g)?.length ?? 0) };
}

const elementOf = (node: Node): Element | null =>
  node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;

/** Text a quote leaves out: controls and what is hidden. */
const SKIPPED = 'button, svg, .sr-only, [aria-hidden="true"]';

/** The text nodes of `range` with selected text in them, in order. */
function selectedTextNodes(range: Range): Text[] {
  const root = range.commonAncestorContainer;
  const nodes: Text[] = [];
  const consider = (node: Text) => {
    if (!range.intersectsNode(node) || elementOf(node)?.closest(SKIPPED)) return;
    const value = node.nodeValue ?? "";
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : value.length;
    if (/\S/.test(value.slice(from, to))) nodes.push(node);
  };
  if (root.nodeType === Node.TEXT_NODE) {
    consider(root as Text);
    return nodes;
  }
  const walker = root.ownerDocument?.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker?.nextNode(); node; node = walker?.nextNode()) consider(node as Text);
  return nodes;
}

/**
 * The lines of the file a selection in its rendered Markdown was written on,
 * from the blocks it starts and ends in (`data-source-start`,
 * `data-source-end`); undefined where a block does not say.
 */
function renderedLines(range: Range, root: Element): { start: number; end: number } | undefined {
  const nodes = selectedTextNodes(range);
  const first = nodes[0] ? elementOf(nodes[0])?.closest("[data-source-start]") : null;
  const last = nodes.at(-1) ? elementOf(nodes.at(-1)!)?.closest("[data-source-end]") : null;
  if (!first || !last || !root.contains(first) || !root.contains(last)) return undefined;
  const start = Number(first.getAttribute("data-source-start"));
  const end = Number(last.getAttribute("data-source-end"));
  return Number.isInteger(start) && Number.isInteger(end) && start > 0 && end >= start
    ? { start, end }
    : undefined;
}

/**
 * What is selected in the preview `root` of `file`. In text shown as it is
 * (`data-file-text`, such as a file's source) the quote keeps its spacing and
 * names its lines; in rendered Markdown it reads as text and names the lines
 * of the blocks it touches.
 */
export function readFileSelection(root: Element, file: QuotedFile): FilePick | null {
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const common = elementOf(range.commonAncestorContainer);
  // An editor reads its own selection (EditorAskRome).
  if (common?.closest(".monaco-editor")) return null;
  const source = common?.closest("[data-file-text]");
  const raw = source && root.contains(source) ? source : null;
  const selected = raw ? range.toString() : rangeText(range);
  const quote = fileQuoteText(selected, raw !== null);
  if (!quote) return null;
  let lines: { start: number; end: number } | undefined;
  if (raw) {
    const before = root.ownerDocument.createRange();
    before.setStart(raw, 0);
    before.setEnd(range.startContainer, range.startOffset);
    lines = selectedLines(selected, before.toString().split("\n").length);
  } else {
    lines = renderedLines(range, root);
  }
  return {
    quotes: [{ messageId: "", author: "guardian", quote }],
    range,
    file: { ...file, ...(lines ? { lines } : {}), ...(raw ? { code: true } : {}) },
  };
}

/** The Ask Rome button and card for one surface of a file, and the comment Add makes. */
function FileAskRomePopover({
  read,
  context,
  events,
  target,
  onAdded,
}: {
  read: (() => FilePick | null) | null;
  context: Element | null;
  events?: AskRomeEvents;
  target: FileAskRomeTarget;
  /** Runs once the comment is added, as to clear a selection the page's own does not hold. */
  onAdded?: () => void;
}) {
  const ask = useAskRome(read, context, events);
  return (
    <AskRomePopover
      ask={ask}
      onAdd={(picked, note) => {
        target.add({ quotes: picked.quotes, note, file: picked.file });
        onAdded?.();
      }}
    />
  );
}

/** Marks the picture a preview shows as the file itself, rather than one in it. */
export const FILE_PICTURE_ATTR = "data-file-picture";
/** The least a picture in a file or an app measures each way to offer Ask Rome, so icons do not. */
export const MIN_PICTURE_SIDE = 80;

/** Whether `image` shows large enough to be a picture and not an icon. */
export function isPicture(image: HTMLImageElement): boolean {
  const { width, height } = image.getBoundingClientRect();
  return width >= MIN_PICTURE_SIDE && height >= MIN_PICTURE_SIDE;
}

/**
 * Ask Rome on the pictures `root`, a file's preview, shows. `file` is the file
 * as a comment names it; without one the comment links the picture.
 */
export function FilePictureAskRome({
  file,
  root,
}: {
  file: QuotedFile | null;
  root: Element | null;
}) {
  const target = useFileAskRomeTarget();
  if (!target || target.textOnly) return null;
  return (
    <PictureAskRome
      quoted={(image) =>
        root?.contains(image) && (image.hasAttribute(FILE_PICTURE_ATTR) || isPicture(image))
          ? {}
          : null
      }
      onAdd={(comment) => target.add(file ? { ...comment, file: { ...file } } : comment)}
    />
  );
}

/** Ask Rome on text selected in `root`, the preview of `file`. */
export function FileAskRome({ file, root }: { file: QuotedFile; root: Element | null }) {
  const target = useFileAskRomeTarget();
  const { path, name } = file;
  const read = useCallback(
    () => (root ? readFileSelection(root, { path, name }) : null),
    [root, path, name],
  );
  if (!target) return null;
  return <FileAskRomePopover read={root ? read : null} context={root} target={target} />;
}

/** The code editor a file's source shows in. */
export type CodeEditor = Parameters<OnMount>[0];

/**
 * What is selected in `editor`, which shows `file`'s source: the text as it
 * is, and its lines. Only while the editor has focus: its selection stays when
 * the focus goes elsewhere.
 */
export function readEditorSelection(editor: CodeEditor, file: QuotedFile): FilePick | null {
  const selection = editor.getSelection();
  const model = editor.getModel();
  const dom = editor.getDomNode();
  if (!editor.hasTextFocus() || !selection || selection.isEmpty() || !model || !dom) return null;
  const selected = model.getValueInRange(selection);
  const quote = fileQuoteText(selected, true);
  if (!quote) return null;
  // The box from the selection's start to its end, inside what the editor shows.
  const rect = () => {
    const box = dom.getBoundingClientRect();
    const from = editor.getScrolledVisiblePosition(selection.getStartPosition());
    const to = editor.getScrolledVisiblePosition(selection.getEndPosition());
    if (!from || !to) return box;
    const top = box.top + Math.max(0, from.top);
    const bottom = box.top + Math.min(box.height, to.top + to.height);
    const left = box.left + Math.min(from.left, to.left);
    return new DOMRect(left, top, Math.abs(to.left - from.left), Math.max(0, bottom - top));
  };
  return {
    quotes: [{ messageId: "", author: "guardian", quote }],
    rect,
    file: { ...file, lines: selectedLines(selected, selection.startLineNumber), code: true },
  };
}

/** Ask Rome on text selected in `editor`, which shows `file`'s source. */
export function EditorAskRome({ file, editor }: { file: QuotedFile; editor: CodeEditor | null }) {
  const target = useFileAskRomeTarget();
  const { path, name } = file;
  const read = useCallback(
    () => (editor ? readEditorSelection(editor, { path, name }) : null),
    [editor, path, name],
  );
  // The editor's selection is no selection of the page: the editor says when it changes.
  const events = useMemo<AskRomeEvents | undefined>(
    () =>
      editor
        ? ({ change }) => {
            const moved = editor.onDidChangeCursorSelection(change);
            const left = editor.onDidBlurEditorText(change);
            return () => {
              moved.dispose();
              left.dispose();
            };
          }
        : undefined,
    [editor],
  );
  if (!target || !editor) return null;
  return (
    <FileAskRomePopover read={read} context={editor.getDomNode()} events={events} target={target} />
  );
}

/**
 * What is selected in `frame`, a page an HTML file draws with nothing in it
 * running (`allow-same-origin` alone). Its text reads as rendered Markdown's
 * does, with no lines. Only while the frame has focus: its selection stays
 * when the focus goes elsewhere.
 */
export function readFrameSelection(frame: HTMLIFrameElement, file: QuotedFile): FilePick | null {
  if (frame.ownerDocument.activeElement !== frame) return null;
  const doc = frame.contentDocument;
  const selection = doc?.getSelection();
  if (!doc || !selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const quote = fileQuoteText(rangeText(range), false);
  if (!quote) return null;
  // The range's box is in the frame's own view; the page's is the frame's box plus it.
  const rect = () => {
    const box = frame.getBoundingClientRect();
    const inner = range.getBoundingClientRect();
    return new DOMRect(
      box.left + frame.clientLeft + inner.left,
      box.top + frame.clientTop + inner.top,
      inner.width,
      inner.height,
    );
  };
  return { quotes: [{ messageId: "", author: "guardian", quote }], rect, file: { ...file } };
}

/** Ask Rome on text selected in `frame`, where an HTML file draws without running. */
export function FrameAskRome({
  file,
  frame,
}: {
  file: QuotedFile;
  frame: HTMLIFrameElement | null;
}) {
  const target = useFileAskRomeTarget();
  const { path, name } = file;
  const read = useCallback(
    () => (frame ? readFrameSelection(frame, { path, name }) : null),
    [frame, path, name],
  );
  // The frame's events stay in its own document, which each load replaces.
  const events = useMemo<AskRomeEvents | undefined>(
    () =>
      frame
        ? ({ down, up, change }) => {
            let doc: Document | null = null;
            const detach = () => {
              doc?.removeEventListener("pointerdown", down, true);
              doc?.removeEventListener("pointerup", up, true);
              doc?.removeEventListener("pointercancel", up, true);
              doc?.removeEventListener("selectionchange", change);
              doc = null;
            };
            const attach = () => {
              detach();
              doc = frame.contentDocument;
              doc?.addEventListener("pointerdown", down, true);
              doc?.addEventListener("pointerup", up, true);
              doc?.addEventListener("pointercancel", up, true);
              doc?.addEventListener("selectionchange", change);
            };
            attach();
            frame.addEventListener("load", attach);
            return () => {
              frame.removeEventListener("load", attach);
              detach();
            };
          }
        : undefined,
    [frame],
  );
  if (!target || !frame) return null;
  return (
    <FileAskRomePopover
      read={read}
      context={frame}
      events={events}
      target={target}
      onAdded={() => frame.contentDocument?.getSelection()?.removeAllRanges()}
    />
  );
}
