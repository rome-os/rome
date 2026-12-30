import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type AskRome, type AskRomePick, AskRomePopover } from "./AskRomePopover";
import {
  ASK_PICTURE_EVENT,
  keptPicture,
  loadPicture,
  pictureAt,
  pictureName,
  pictureSource,
} from "./picture-quote";
import type { DraftQuote, PictureQuoteSource } from "./reply-draft";

/** How long the pointer rests on a picture before Ask Rome shows, and stays off it before it goes. */
const SHOW_MS = 120;
const HIDE_MS = 200;
/** How far inside the picture's corner the button sits. */
const INSET = 8;
/** What a tap already does something on. */
const PRESSABLE = 'a, button, [role="button"], [data-rmiz]';

type PicturePick = AskRomePick & { image: HTMLImageElement; picture: PictureQuoteSource };

/** The comment on `image`, quoting its name. */
function pickOf(image: HTMLImageElement, quoted?: Partial<DraftQuote>): PicturePick | null {
  const picture = pictureSource(image);
  if (!picture) return null;
  const quote = pictureName(image, picture.src);
  return {
    quotes: [{ messageId: "", author: "guardian", quote, ...quoted }],
    image,
    picture,
  };
}

/**
 * Ask Rome on a picture (docs/domains/chats.md#comment): a button on the
 * picture's corner while the pointer rests on it, or after a tap on one that
 * does nothing else, and the card Ask Rome opens on a selection.
 * `ASK_PICTURE_EVENT` on a picture opens its card at once. `quoted` answers
 * what a comment on a picture names besides its address, or null for one that
 * takes none, as one outside the surface. `within` is the box the pictures
 * scroll in.
 */
export function PictureAskRome({
  quoted,
  within,
  refusal,
  onAdd,
}: {
  quoted: (image: HTMLImageElement) => Partial<DraftQuote> | null;
  within?: Element | null;
  refusal?: string | null;
  onAdd: (
    comment: { quotes: DraftQuote[]; note: string; picture: PictureQuoteSource },
    image: HTMLImageElement,
  ) => void | Promise<boolean>;
}) {
  const { t } = useTranslation("chat");
  const [picked, setPicked] = useState<PicturePick | null>(null);
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState("");
  const [unreadable, setUnreadable] = useState(false);
  const anchor = useRef<AskRome["anchor"]["current"]>({
    getBoundingClientRect: () => new DOMRect(),
  });
  const latest = useRef({ quoted, within, picked, writing });
  latest.current = { quoted, within, picked, writing };

  const close = useCallback(() => {
    setPicked(null);
    setWriting(false);
    setNote("");
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let next: HTMLImageElement | null = null;
    const after = (ms: number, run: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(run, ms);
    };
    const pick = (image: HTMLImageElement): boolean => {
      const about = latest.current.quoted(image);
      const found = about && pickOf(image, about);
      if (!found) return false;
      anchor.current = {
        contextElement: image,
        getBoundingClientRect: () => {
          const box = image.getBoundingClientRect();
          const view = latest.current.within?.getBoundingClientRect();
          const top = Math.max(box.top, view?.top ?? 0);
          const right = Math.min(box.right, view?.right ?? window.innerWidth);
          return new DOMRect(right - INSET, top + INSET, 0, 0);
        },
      };
      setPicked(found);
      return true;
    };
    const leave = () => {
      next = null;
      clearTimeout(timer);
      if (latest.current.picked && !latest.current.writing) after(HIDE_MS, close);
    };
    let under: EventTarget | undefined;
    const onOver = (event: PointerEvent) => {
      if (latest.current.writing) return;
      under = event.composedPath()[0];
      // A shadow root's own target, for a picture in an app.
      const target = under as Element | undefined;
      const shown = latest.current.picked;
      const button = target?.closest?.("[data-ask-rome]");
      if (button) {
        // On its own button the picture keeps it. Another's is over a selection.
        if (shown) clearTimeout(timer);
        return;
      }
      const image = pictureAt(target);
      const taps = event.pointerType === "touch" && image?.closest(PRESSABLE);
      // A press that moves is making a selection or dragging.
      if (!image || taps || (event.buttons && event.pointerType !== "touch")) return leave();
      if (image === shown?.image) return clearTimeout(timer);
      if (image === next) return;
      leave();
      if (!latest.current.quoted(image)) return;
      next = image;
      after(SHOW_MS, () => {
        next = null;
        // A selection's own button comes first.
        if (!latest.current.picked && document.querySelector('[data-ask-rome="selection"]')) return;
        if (!image.isConnected || !pick(image)) setPicked(null);
      });
    };
    // A shadow root keeps `pointerover` between two of its own elements to
    // itself, but not `pointermove`.
    const onMove = (event: PointerEvent) => {
      if (event.composedPath()[0] !== under) onOver(event);
    };
    const onLeave = (event: PointerEvent) => {
      if (event.pointerType !== "touch") leave();
    };
    const onAsk = (event: Event) => {
      const image = pictureAt(event.composedPath()[0]);
      if (!image || !pick(image)) return;
      clearTimeout(timer);
      setNote("");
      setWriting(true);
    };
    document.addEventListener("pointerover", onOver, true);
    document.addEventListener("pointermove", onMove, true);
    document.documentElement.addEventListener("pointerleave", onLeave);
    document.addEventListener(ASK_PICTURE_EVENT, onAsk);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerover", onOver, true);
      document.removeEventListener("pointermove", onMove, true);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      document.removeEventListener(ASK_PICTURE_EVENT, onAsk);
    };
  }, [close]);

  // Loaded while the note is written: a picture Rome cannot read says so on
  // the card, and is not added.
  const asked = writing ? picked?.picture : undefined;
  const readable = useRef<Promise<boolean>>(Promise.resolve(true));
  useEffect(() => {
    setUnreadable(false);
    if (!asked) return;
    const loading = new AbortController();
    readable.current = loadPicture(asked, loading.signal).then(
      () => !loading.signal.aborted,
      () => {
        if (!loading.signal.aborted) setUnreadable(true);
        return false;
      },
    );
    return () => loading.abort();
  }, [asked]);

  // The picture may have changed under its button, as a slideshow's does.
  const open = (next: boolean) => {
    const about = next && picked && quoted(picked.image);
    if (about) setPicked(pickOf(picked.image, about) ?? picked);
    setWriting(next);
  };

  return (
    <AskRomePopover
      ask={{ picked, writing, setWriting: open, note, setNote, close, anchor }}
      refusal={refusal ?? (unreadable ? t("comment.pictureUnreadable") : null)}
      onAdd={async ({ quotes, picture, image }, text) => {
        // False too when the card was closed meanwhile.
        if (!(await readable.current)) return false;
        const kept = await keptPicture(picture);
        return (await onAdd({ quotes, note: text, picture: kept }, image)) !== false;
      }}
    />
  );
}
