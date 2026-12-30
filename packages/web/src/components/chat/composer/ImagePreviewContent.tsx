import {
  cloneElement,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type ImgHTMLAttributes,
  type ReactElement,
} from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  MessageCirclePlus,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ControlledProps } from "react-medium-image-zoom";
import { Button } from "@rome-os/ui/button";
import { cn } from "@rome-os/ui/cn";
import { IconButton } from "@rome-os/ui/icon-button";
import { Spinner } from "@rome-os/ui/spinner";
// The desktop app bundles this file too (PictureWindow.tsx), where `@/` is
// another package, so it and what it imports use relative paths.
import { useDesktop } from "../../../hooks/use-desktop";
import {
  placeOf,
  type ReplyPicture,
  samePictures,
  VIEWER_PICTURE_ATTR,
} from "../../../lib/reply-pictures";
import {
  resolveViewerSource,
  showViewerOriginal,
  useViewerSource,
  viewerSourceOf,
} from "../../../lib/viewer-sources";

export type PreviewContentProps = Parameters<NonNullable<ControlledProps["ZoomContent"]>>[0];
type ModalImage = ReactElement<ImgHTMLAttributes<HTMLImageElement>>;
const MIN_SCALE = 1;
const MAX_SCALE = 4;
const SCALE_STEP = 0.25;
// The most one event of a pinch counts for. A mouse's Ctrl+wheel arrives as
// the same event, with a whole notch in it.
const PINCH_MAX_DELTA = 25;
// The pixels in one line of a wheel event that counts in lines.
const WHEEL_LINE = 16;
// A swipe pages when it moves this far sideways, and mostly sideways.
const SWIPE_DISTANCE = 50;
const SWIPE_RATIO = 1.5;

/**
 * Space around an open picture. A phone gives it little, so a picture as wide
 * as the column still opens larger than its thumbnail.
 */
export function viewerMargin(desktop: boolean): number {
  return desktop ? 64 : 16;
}

export type ImagePreviewContentProps = PreviewContentProps & {
  /**
   * The picture is one in a chat reply, not a composer preview. A reply picture
   * has a Download button and opens from its own shape. A composer preview is a
   * blob of what was just picked, in a square card, so it has neither.
   */
  inReply?: boolean;
  /** What Download saves, when it is not the viewer's own image: the original of a thumbnail. */
  downloadSrc?: string;
  /**
   * The pictures of the picture's message that open a viewer, and this one's
   * place among them, and the message's root. Read when the viewer opens, and
   * again whenever the root's pictures change while it is open. With two or
   * more, the viewer pages between them.
   */
  pictures?: () => { pictures: ReplyPicture[]; index: number; root: Element | null };
  /**
   * The viewer is a window of its own, not a layer over the chat. The window
   * has its own close button, there is no page behind to click back to, and no
   * thumbnail the picture grew from, so every picture comes from `pictures`.
   */
  standalone?: boolean;
  /**
   * Asks Rome about the picture at `src`, the one shown, once the viewer has
   * closed. Absent, or null when read, the viewer offers no Ask Rome.
   */
  askRome?: () => ((src: string) => void) | null;
};

/** The file name at the end of `src`, or nothing for an address that does not parse. */
function fileName(src: string): string {
  try {
    return decodeURIComponent(new URL(src, window.location.href).pathname.split("/").pop() ?? "");
  } catch {
    return "";
  }
}

/**
 * Saves the picture at `src`. A same-origin file downloads through a link. A
 * picture from another origin opens in a new tab, because a link's `download`
 * ignores it and a fetch needs the host's CORS consent. Both run inside the
 * tap, since Safari blocks a tab opened after an `await`.
 */
export function downloadImage(src: string) {
  try {
    const url = new URL(src, window.location.href);
    if (url.origin === window.location.origin) {
      const link = document.createElement("a");
      link.href = url.href;
      link.download = fileName(src) || "image";
      link.click();
      return;
    }
  } catch {
    // A URL that does not parse opens as it is.
  }
  window.open(src, "_blank", "noopener,noreferrer");
}

export function ImagePreviewContent({
  img,
  modalState,
  onUnzoom,
  inReply = false,
  downloadSrc,
  pictures: readPictures,
  standalone = false,
  askRome,
}: ImagePreviewContentProps) {
  const { t } = useTranslation("chat");
  const desktop = useDesktop();
  // The pictures of the message, kept in step with it while the viewer is open.
  // The page shown is found in them by its address, so a list that grows or
  // shrinks under the viewer never skips or repeats a picture. `hint` is the
  // last place it was found, for a picture listed twice.
  const [group, setGroup] = useState<ReplyPicture[]>([]);
  const [view, setView] = useState({ src: "", hint: 0 });
  const read = useRef(readPictures);
  read.current = readPictures;
  const swipe = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  // The fingers down on the viewer. A second one ends the swipe, and no swipe
  // starts again until every finger is up.
  const touches = useRef(new Set<number>());
  const multiTouch = useRef(false);
  const paging = inReply && group.length >= 2;
  const listed = paging || (standalone && group.length > 0);
  const index = listed ? placeOf(group, view.src, view.hint) : 0;
  const current = listed ? group[index] : undefined;
  // Only the picture the viewer grew from shows through the library's own
  // image. Every other page is drawn here, from what `viewer-sources` picks.
  const paged = listed && current?.src !== downloadSrc;
  const pageKey = `${index}:${current?.src}`;
  // How the last picture that finished loading, or failed to, ended.
  const [settled, setSettled] = useState<{ page: string; loaded: boolean } | null>(null);
  const pageState = settled?.page === pageKey ? (settled.loaded ? "loaded" : "failed") : "loading";
  const currentOriginal = inReply ? (paged ? current?.src : downloadSrc) : undefined;
  const pageSource = useViewerSource(currentOriginal ?? "");
  const [loadingOriginal, setLoadingOriginal] = useState(false);
  const [scale, setScale] = useState(MIN_SCALE);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const viewport = useRef<HTMLDivElement>(null);
  const suppressBackdropClick = useRef(false);
  const drag = useRef<{
    pointerId: number;
    x: number;
    y: number;
    panX: number;
    panY: number;
  } | null>(null);

  const reset = () => {
    setScale(MIN_SCALE);
    setPan({ x: 0, y: 0 });
  };
  const changeScale = (delta: number) => {
    setScale((current) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, current + delta)));
    setPan({ x: 0, y: 0 });
  };

  /** `to`, kept within the edges of the picture at `nextScale`, give or take a margin. */
  const boundPan = (to: { x: number; y: number }, nextScale: number) => {
    const picture =
      viewport.current?.querySelector("img[data-preview-current]") ??
      viewport.current?.querySelector("img");
    if (!picture || !viewport.current) return to;
    const shown = picture.getBoundingClientRect();
    const bounds = viewport.current.getBoundingClientRect();
    const limitX = Math.max(0, ((shown.width / scale) * nextScale - bounds.width) / 2 + 32);
    const limitY = Math.max(0, ((shown.height / scale) * nextScale - bounds.height) / 2 + 32);
    return {
      x: Math.max(-limitX, Math.min(limitX, to.x)),
      y: Math.max(-limitY, Math.min(limitY, to.y)),
    };
  };

  // A trackpad sends events faster than the viewer draws, so each one starts
  // from the last, not from what is drawn.
  const latest = useRef({ scale, pan });
  latest.current = { scale, pan };

  // Two fingers sliding on a trackpad, or a mouse's wheel, move an enlarged
  // picture. A pinch reaches the page as a wheel event with `ctrlKey`: it zooms
  // by what the fingers did, about the point under the pointer.
  const onWheel = useRef<(event: WheelEvent) => void>(() => {});
  onWheel.current = (event) => {
    // Else the viewer's library closes, and the browser zooms the whole page
    // on a pinch or goes back a page on a slide sideways.
    event.preventDefault();
    event.stopPropagation();
    if (modalState !== "LOADED" || !viewport.current) return;
    const from = latest.current;
    if (!event.ctrlKey) {
      if (from.scale === MIN_SCALE) return;
      // Firefox counts a mouse's wheel in lines.
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE : 1;
      const to = boundPan(
        { x: from.pan.x - event.deltaX * unit, y: from.pan.y - event.deltaY * unit },
        from.scale,
      );
      latest.current = { scale: from.scale, pan: to };
      setPan(to);
      return;
    }
    const delta = Math.max(-PINCH_MAX_DELTA, Math.min(PINCH_MAX_DELTA, event.deltaY));
    const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, from.scale * Math.exp(-delta / 100)));
    const bounds = viewport.current.getBoundingClientRect();
    const x = event.clientX - bounds.left - bounds.width / 2;
    const y = event.clientY - bounds.top - bounds.height / 2;
    const ratio = next / from.scale;
    const to =
      next === MIN_SCALE
        ? { x: 0, y: 0 }
        : boundPan({ x: x - (x - from.pan.x) * ratio, y: y - (y - from.pan.y) * ratio }, next);
    latest.current = { scale: next, pan: to };
    setScale(next);
    setPan(to);
  };
  useEffect(() => {
    const viewer = viewport.current;
    if (!viewer) return;
    // React listens passively, which cannot keep the browser from acting too.
    const listener = (event: WheelEvent) => onWheel.current(event);
    viewer.addEventListener("wheel", listener, { passive: false });
    return () => viewer.removeEventListener("wheel", listener);
  }, []);

  const viewerOpen = modalState !== "UNLOADED";
  useEffect(() => {
    if (!viewerOpen || !read.current) return;
    touches.current.clear();
    multiTouch.current = false;
    const first = read.current();
    setGroup(first.pictures);
    setView({ src: first.pictures[first.index]?.src ?? "", hint: first.index });
    if (!first.root) return;
    // A message that streams while the viewer is open gains pictures, and one
    // may fail to load and leave. Read the root again whenever its marks move.
    const observer = new MutationObserver(() => {
      const next = read.current?.().pictures;
      if (!next) return;
      setGroup((prev) => (samePictures(prev, next) ? prev : next));
      setView((prev) => {
        const at = placeOf(next, prev.src, prev.hint);
        const src = next[at]?.src ?? prev.src;
        return src === prev.src && at === prev.hint ? prev : { src, hint: at };
      });
    });
    observer.observe(first.root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [VIEWER_PICTURE_ATTR, "data-viewer-src"],
    });
    return () => observer.disconnect();
  }, [viewerOpen]);

  useEffect(() => {
    if (currentOriginal) void resolveViewerSource(currentOriginal);
  }, [currentOriginal]);

  // A window names the picture it shows, as an app's window names its file.
  const title = standalone && current ? current.alt || fileName(current.src) : undefined;
  useEffect(() => {
    if (title) document.title = title;
  }, [title]);

  // The neighbours load before they are asked for, as the viewer would show them.
  useEffect(() => {
    if (!paging) return;
    for (const neighbour of [index - 1, index + 1]) {
      const src = group[neighbour]?.src;
      if (!src) continue;
      void resolveViewerSource(src).then(() => {
        new Image().src = viewerSourceOf(src).shown;
      });
    }
  }, [paging, index, group]);

  /** Pages by `delta`, stopping at the first and the last picture. */
  const go = (delta: number) => {
    // Read the message again, so the step starts from what it holds now.
    const pictures = read.current?.().pictures ?? group;
    const at = placeOf(pictures, view.src, view.hint);
    const next = at + delta;
    if (at < 0 || next < 0 || next >= pictures.length) return;
    setGroup((prev) => (samePictures(prev, pictures) ? prev : pictures));
    setView({ src: pictures[next]?.src ?? "", hint: next });
    reset();
  };

  useEffect(() => {
    if (modalState === "UNLOADED") {
      setScale(MIN_SCALE);
      setPan({ x: 0, y: 0 });
      drag.current = null;
    }
  }, [modalState]);

  const active = modalState === "LOADED";

  // The card opens over the chat, which the open viewer keeps from focus.
  const asking = useRef<string | null>(null);
  const ask = viewerOpen ? askRome?.() : null;
  const askRef = useRef(askRome);
  askRef.current = askRome;
  useEffect(() => {
    const src = asking.current;
    if (modalState !== "UNLOADED" || !src) return;
    asking.current = null;
    const frame = requestAnimationFrame(() => askRef.current?.()?.(src));
    return () => cancelAnimationFrame(frame);
  }, [modalState]);

  // Keys go through the document, as the library's Escape does. A focused button
  // that turns disabled at the end of the pictures hands its focus to the page,
  // and a key handler on the viewer would then hear nothing.
  const onKey = useRef<(event: KeyboardEvent) => void>(() => {});
  onKey.current = (event) => {
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || target.matches("input, textarea, select"))
    ) {
      return;
    }
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      changeScale(SCALE_STEP);
    } else if (event.key === "-") {
      event.preventDefault();
      changeScale(-SCALE_STEP);
    } else if (event.key === "0") {
      event.preventDefault();
      reset();
    } else if (
      paging &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      event.preventDefault();
      go(event.key === "ArrowLeft" ? -1 : 1);
    }
  };
  useEffect(() => {
    if (!active) return;
    const listener = (event: KeyboardEvent) => onKey.current(event);
    document.addEventListener("keydown", listener, true);
    return () => document.removeEventListener("keydown", listener, true);
  }, [active]);

  const image = modalImage(img);
  // Download saves the original of the picture shown, never a thumbnail.
  const saveSrc = paged ? current?.src : (downloadSrc ?? image?.props.src);
  return (
    <div
      ref={viewport}
      className={cn("absolute inset-0 overflow-clip", paging && "touch-none")}
      data-preview-state={modalState}
      data-preview-pannable={active && scale > MIN_SCALE}
      onClick={(event) => {
        event.stopPropagation();
        if (suppressBackdropClick.current) {
          suppressBackdropClick.current = false;
          return;
        }
        if (event.target === event.currentTarget && !standalone) onUnzoom(event.nativeEvent);
      }}
      onPointerDown={(event) => {
        if (event.pointerType === "touch") {
          touches.current.add(event.pointerId);
          if (touches.current.size > 1) {
            // A second finger is a pinch, not a swipe.
            multiTouch.current = true;
            swipe.current = null;
          } else if (!multiTouch.current && paging && active && scale === MIN_SCALE) {
            swipe.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
          }
        }
        if (!active || scale === MIN_SCALE || event.button !== 0) return;
        if (!(event.target instanceof HTMLImageElement)) return;
        event.preventDefault();
        suppressBackdropClick.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          panX: pan.x,
          panY: pan.y,
        };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (!start || start.pointerId !== event.pointerId) return;
        const to = {
          x: start.panX + event.clientX - start.x,
          y: start.panY + event.clientY - start.y,
        };
        setPan(boundPan(to, scale));
      }}
      onPointerUp={(event) => {
        if (event.pointerType === "touch") {
          touches.current.delete(event.pointerId);
          if (touches.current.size === 0) multiTouch.current = false;
        }
        const start = swipe.current;
        if (start?.pointerId === event.pointerId) {
          swipe.current = null;
          const dx = event.clientX - start.x;
          const dy = event.clientY - start.y;
          if (
            scale === MIN_SCALE &&
            Math.abs(dx) > SWIPE_DISTANCE &&
            Math.abs(dx) > SWIPE_RATIO * Math.abs(dy)
          ) {
            go(dx < 0 ? 1 : -1);
            return;
          }
        }
        if (drag.current?.pointerId !== event.pointerId) return;
        drag.current = null;
        event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onPointerCancel={(event) => {
        if (event.pointerType === "touch") {
          touches.current.delete(event.pointerId);
          if (touches.current.size === 0) multiTouch.current = false;
        }
        swipe.current = null;
        drag.current = null;
        suppressBackdropClick.current = false;
      }}
    >
      <div
        data-preview-transform
        className="pointer-events-none absolute inset-0 [&_img]:pointer-events-auto [&_img]:touch-none [&_img]:select-none"
        style={{
          transform: active
            ? `translate(${pan.x}px, ${pan.y}px) scale(${scale})`
            : "translate(0px, 0px) scale(1)",
        }}
        onDragStart={(event) => event.preventDefault()}
      >
        {image &&
          (inReply
            ? cloneElement(image, {
                "data-preview-current": paged ? undefined : "",
                // The library's image keeps its place, hidden, so the viewer
                // still closes on its transition.
                style: { ...image.props.style, visibility: paged ? "hidden" : undefined },
              } as ImgHTMLAttributes<HTMLImageElement>)
            : clipToThumbnail(image, modalState))}
        {paged && current && (
          <div
            className="absolute flex items-center justify-center"
            style={{ inset: standalone ? 0 : viewerMargin(desktop) }}
          >
            {standalone && pageState === "loading" && (
              <Spinner className="absolute text-muted-foreground" />
            )}
            {standalone && pageState === "failed" && (
              <span role="alert" className="absolute text-ui text-muted-foreground">
                {t("markdown.imageNotAvailable")}
              </span>
            )}
            <img
              key={pageKey}
              data-preview-current=""
              src={pageSource.shown}
              alt={current.alt}
              draggable={false}
              onLoad={() => setSettled({ page: pageKey, loaded: true })}
              onError={() => setSettled({ page: pageKey, loaded: false })}
              className={cn(
                "max-h-full max-w-full object-contain transition-opacity",
                modalState === "UNLOADING" ? "opacity-0" : "opacity-100",
                standalone && pageState === "failed" && "invisible",
              )}
              // The page leaves with the backdrop, not back to a thumbnail it
              // did not come from.
              style={{ transitionDuration: "var(--preview-return-duration, 280ms)" }}
            />
          </div>
        )}
      </div>
      {/* Close comes first in the DOM, so it keeps the viewer's initial focus. */}
      <div className="absolute right-4 top-4 flex flex-row-reverse gap-2">
        {!standalone && (
          <IconButton
            data-preview-controls
            label={t("composer.closeImagePreview")}
            icon={<X aria-hidden />}
            onClick={(event) => onUnzoom(event.nativeEvent)}
            disabled={modalState === "UNLOADING"}
            className="rounded-full border-border bg-surface shadow-sm"
          />
        )}
        {ask && currentOriginal && (
          <Button
            data-preview-controls
            variant="outline"
            disabled={!active}
            onClick={(event) => {
              asking.current = currentOriginal;
              onUnzoom(event.nativeEvent);
            }}
            className="rounded-full bg-surface shadow-sm"
          >
            <MessageCirclePlus aria-hidden />
            {t("comment.askRome")}
          </Button>
        )}
        {inReply && saveSrc && (
          <IconButton
            data-preview-controls
            label={t("composer.downloadImage")}
            icon={<Download aria-hidden />}
            onClick={() => downloadImage(saveSrc)}
            disabled={modalState === "UNLOADING"}
            className="rounded-full border-border bg-surface shadow-sm"
          />
        )}
      </div>
      {paging && (
        <>
          <output
            data-preview-controls
            aria-live="polite"
            className="absolute left-4 top-4 flex h-[var(--control-h-md)] items-center rounded-full border border-border bg-surface px-3 text-ui tabular-nums text-foreground shadow-sm"
          >
            {t("composer.imageCounter", { current: index + 1, total: group.length })}
          </output>
          <IconButton
            data-preview-controls
            label={t("composer.previousImage")}
            icon={<ChevronLeft aria-hidden />}
            onClick={() => go(-1)}
            disabled={!active || index === 0}
            className="absolute left-4 top-1/2 -translate-y-1/2 rounded-full border-border bg-surface shadow-sm"
          />
          <IconButton
            data-preview-controls
            label={t("composer.nextImage")}
            icon={<ChevronRight aria-hidden />}
            onClick={() => go(1)}
            disabled={!active || index === group.length - 1}
            className="absolute right-4 top-1/2 -translate-y-1/2 rounded-full border-border bg-surface shadow-sm"
          />
        </>
      )}
      {currentOriginal && pageSource.large && (
        <Button
          data-preview-controls
          variant="outline"
          size="sm"
          disabled={!active || loadingOriginal}
          onClick={() => {
            setLoadingOriginal(true);
            void showViewerOriginal(currentOriginal).finally(() => setLoadingOriginal(false));
          }}
          className="absolute bottom-20 left-1/2 -translate-x-1/2 rounded-full bg-surface shadow-sm"
        >
          {t("composer.viewOriginal", { size: megabytes(pageSource.size ?? 0) })}
        </Button>
      )}
      <div
        data-preview-controls
        className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-surface p-2 text-foreground shadow-sm"
      >
        <IconButton
          label={t("composer.zoomOut")}
          icon={<ZoomOut aria-hidden />}
          disabled={!active || scale === MIN_SCALE}
          onClick={() => changeScale(-SCALE_STEP)}
        />
        <output
          className="min-w-12 text-center text-ui tabular-nums"
          aria-label={t("composer.zoomLevel")}
        >
          {Math.round(scale * 100)}%
        </output>
        <IconButton
          label={t("composer.zoomIn")}
          icon={<ZoomIn aria-hidden />}
          disabled={!active || scale === MAX_SCALE}
          onClick={() => changeScale(SCALE_STEP)}
        />
        <IconButton
          label={t("composer.resetZoom")}
          icon={<RotateCcw aria-hidden />}
          disabled={!active || scale === MIN_SCALE}
          onClick={reset}
        />
      </div>
    </div>
  );
}

/** `bytes` in MB, to one decimal place. */
function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

export function modalImage(img: PreviewContentProps["img"]): ModalImage | null {
  return isValidElement<ImgHTMLAttributes<HTMLImageElement>>(img) ? img : null;
}

/**
 * The viewer's image, cropped to its card's centered square with the card's
 * 8px radius at 96px whenever it is not fully open, so it leaves and returns
 * as the thumbnail the guardian clicked rather than as the full frame.
 */
export function clipToThumbnail(image: ModalImage, modalState: PreviewContentProps["modalState"]) {
  const width = Number(image.props.style?.width) || 1;
  const height = Number(image.props.style?.height) || 1;
  const side = Math.min(width, height);
  const insetX = ((width - side) / width) * 50;
  const insetY = ((height - side) / height) * 50;
  const thumbnailClip = `inset(${insetY}% ${insetX}% round ${(side / width) * (100 / 12)}% / ${(side / height) * (100 / 12)}%)`;
  return cloneElement(image, {
    style: {
      ...image.props.style,
      clipPath:
        modalState === "LOADING" || modalState === "LOADED"
          ? "inset(0% 0% round 0% / 0%)"
          : thumbnailClip,
    },
    onTransitionEnd: (event) => {
      // The clip transitions too, and only the transform's end tells the
      // viewer the move is over.
      if (event.propertyName === "transform") image.props.onTransitionEnd?.(event);
    },
  });
}
