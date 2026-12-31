import {
  Fragment,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { MonitorSmartphone } from "lucide-react";
import { plainDeviceLinks } from "@rome/api-types/device-link";
import { DeviceBlocks } from "@/lib/device-blocks";
import { copyTextLayout, replaceAsTyped } from "./composer-field";

/** What a delete of a character or a word takes from the cursor, as the browser counts a word. */
function deleteReach(el: HTMLTextAreaElement, forward: boolean, word: boolean): [number, number] {
  const at = el.selectionStart;
  let gap = 0;
  if (word) {
    getSelection()?.modify?.("extend", forward ? "forward" : "backward", "word");
    const { selectionStart: start, selectionEnd: end } = el;
    el.setSelectionRange(at, at);
    if (start !== end) return [start, end];
    // Firefox extends no selection in a field: up to the word, which is enough to see a block there.
    const spaces = forward ? /^[^\S\u2003]*/ : /\s*$/;
    gap = (forward ? el.value.slice(at) : el.value.slice(0, at)).match(spaces)?.[0].length ?? 0;
  }
  return forward ? [at, at + gap + 1] : [at - gap - 1, at];
}

/**
 * Devices in a composer's textarea, each one block: the cursor never rests
 * inside it, and it deletes as a whole. `text` is the message, with its device
 * links; `value` is what the textarea holds for it.
 */
export function useDeviceBlocks({
  textareaRef,
  text,
  setText,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  text: string;
  setText: (text: string) => void;
}) {
  const [blocks] = useState(() => new DeviceBlocks());
  const value = useMemo(() => blocks.show(text), [blocks, text]);
  const setValue = useCallback((next: string) => setText(blocks.links(next)), [blocks, setText]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    let caret = el.selectionStart;
    // The cursor last moved by a press on the field, not by a key. A press on a
    // phone's keyboard moves it one character at a time, with no key.
    let pressed = false;
    const press = () => {
      pressed = true;
    };
    const key = () => {
      pressed = false;
    };

    // A cursor that walks into a block, by a character or a word, lands past it,
    // and one put there goes to the nearer end. A selection takes a block whole, or lets go of it whole.
    const leaveBlocks = () => {
      if (document.activeElement !== el) return;
      const { selectionStart: start, selectionEnd: end, selectionDirection: way } = el;
      const found = blocks.find(el.value);
      const around = (at: number) => found.find((block) => block.start < at && at < block.end);
      const first = around(start);
      const last = around(end);
      if (start === end) {
        if (first) {
          const near = start - first.start < first.end - start ? first.start : first.end;
          const to =
            (pressed && Math.abs(start - caret) !== 1) || (first.start < caret && caret < first.end)
              ? near
              : caret <= first.start
                ? first.end
                : first.start;
          el.setSelectionRange(to, to);
        }
      } else if (first || last) {
        const back = way === "backward";
        const shrinks = back ? start > caret : end < caret;
        el.setSelectionRange(
          first ? (back && shrinks ? first.end : first.start) : start,
          last ? (!back && shrinks ? last.start : last.end) : end,
          way,
        );
      }
      caret = el.selectionDirection === "backward" ? el.selectionStart : el.selectionEnd;
    };

    const beforeInput = (event: InputEvent) => {
      if (event.isComposing) return;
      // `selectionchange` comes late: a press and a key right after it get here first.
      leaveBlocks();
      // A delete of a line takes its blocks whole by itself.
      const kind = /^delete(Content|Word)(Back|For)ward$/.exec(event.inputType);
      if (!kind || el.selectionStart !== el.selectionEnd) return;
      const [start, end] = deleteReach(el, kind[2] === "For", kind[1] === "Word");
      const cut = blocks.find(el.value).filter((block) => block.start < end && start < block.end);
      if (cut.length === 0) return;
      const last = cut[cut.length - 1];
      // Windows takes the space after a word along with it, and a block starts with one.
      const spaceOnly = start < last.start && end === last.start + 1;
      // Safari deletes from the selection it had before this event, so the edit is made here.
      event.preventDefault();
      replaceAsTyped(
        el,
        Math.min(start, cut[0].start),
        spaceOnly ? last.start : Math.max(end, last.end),
        "",
      );
    };

    // Some phone keyboards delete without asking first.
    const input = (event: Event) => {
      // An undo passes through what was left on its way back to the whole block.
      if ((event as InputEvent).inputType?.startsWith("history")) return;
      const left = blocks.remnant(el.value);
      if (left) replaceAsTyped(el, left.start, left.end, "");
    };

    const copy = (event: ClipboardEvent) => {
      const { selectionStart: start, selectionEnd: end } = el;
      const picked = el.value.slice(start, end);
      if (!event.clipboardData || blocks.find(picked).length === 0) return;
      event.preventDefault();
      event.clipboardData.setData("text/plain", plainDeviceLinks(blocks.links(picked)));
      if (event.type === "cut" && !el.readOnly) replaceAsTyped(el, start, end, "");
    };

    // Only picking makes a block, so a pasted link pastes as its text.
    const paste = (event: ClipboardEvent) => {
      const pasted = event.clipboardData?.getData("text/plain") ?? "";
      const plain = plainDeviceLinks(pasted);
      if (plain === pasted || el.readOnly || event.clipboardData?.files.length) return;
      event.preventDefault();
      replaceAsTyped(el, el.selectionStart, el.selectionEnd, plain);
    };

    document.addEventListener("selectionchange", leaveBlocks);
    el.addEventListener("pointerdown", press);
    el.addEventListener("keydown", key);
    el.addEventListener("beforeinput", beforeInput);
    el.addEventListener("input", input);
    el.addEventListener("copy", copy);
    el.addEventListener("cut", copy);
    el.addEventListener("paste", paste);
    return () => {
      document.removeEventListener("selectionchange", leaveBlocks);
      el.removeEventListener("pointerdown", press);
      el.removeEventListener("keydown", key);
      el.removeEventListener("beforeinput", beforeInput);
      el.removeEventListener("input", input);
      el.removeEventListener("copy", copy);
      el.removeEventListener("cut", copy);
      el.removeEventListener("paste", paste);
    };
  }, [blocks, textareaRef]);

  /** `value`, or a part of it, with each device's fill and icon drawn. */
  const draw = useCallback(
    (part: string): ReactNode => {
      const pieces: ReactNode[] = [];
      let end = 0;
      for (const block of blocks.find(part)) {
        pieces.push(
          <Fragment key={block.start}>
            {part.slice(end, block.start)}
            <span data-device-block>
              <MonitorSmartphone aria-hidden />
              {part.slice(block.start, block.end)}
            </span>
          </Fragment>,
        );
        end = block.end;
      }
      return pieces.length > 0 ? [...pieces, part.slice(end)] : part;
    },
    [blocks],
  );

  return { blocks, value, setValue, draw };
}

/**
 * The fills and icons of the devices in the field, drawn under its own text.
 * Render it before the textarea in a `relative` wrapper of the field's size.
 */
export function DeviceBlocksLayer({
  textareaRef,
  value,
  draw,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  draw: (value: string) => ReactNode;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const drawn = draw(value);
  const empty = drawn === value;

  useLayoutEffect(() => {
    const el = textareaRef.current;
    const layer = layerRef.current;
    if (!el || !layer) return;
    copyTextLayout(el, layer);
    const place = () => {
      // Less the scrollbar, so the names wrap where the field's text does.
      layer.style.width = `${el.clientWidth}px`;
      layer.scrollTop = el.scrollTop;
    };
    place();
    el.addEventListener("scroll", place);
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    resized?.observe(el);
    return () => {
      el.removeEventListener("scroll", place);
      resized?.disconnect();
    };
  }, [textareaRef, empty]);
  // A new line can scroll the field before its scroll event.
  useLayoutEffect(() => {
    if (layerRef.current && textareaRef.current)
      layerRef.current.scrollTop = textareaRef.current.scrollTop;
  });

  if (empty) return null;
  return (
    <div
      ref={layerRef}
      aria-hidden
      data-device-blocks
      className="pointer-events-none absolute inset-y-0 left-0 overflow-hidden whitespace-pre-wrap break-words text-transparent"
    >
      {drawn}
      {/* A trailing newline needs a character after it to take up its line, as in the field. */}
      {"\u200b"}
    </div>
  );
}
