import {
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Controlled as ControlledZoom } from "react-medium-image-zoom";
import "./composer/pending-image-preview.css";
import { useDesktop } from "@/hooks/use-desktop";
import { mediaKindOfSrc, thumbnailSrc } from "@/lib/asset-links";
import { desktopPictures } from "@/lib/electron-shell";
import { replyPictures, VIEWER_PICTURE_ATTR } from "@/lib/reply-pictures";
import { resolveViewerSource, useViewerSource, VIEWER_LARGE_WIDTH } from "@/lib/viewer-sources";
import { cn } from "@/lib/utils";
import { FileChip } from "./FileChip";
import { ASK_PICTURE_EVENT, ASKS_PICTURES_ATTR } from "./reply/picture-quote";
import { UnsharedFile, useSharedFile } from "./shared-files";
import {
  ImagePreviewContent,
  type PreviewContentProps,
  viewerMargin,
} from "./composer/ImagePreviewContent";

const NoGlyph = () => null;

/**
 * What asks Rome about a picture of `trigger`'s message, by its address, or
 * null where the transcript takes no comment on one.
 */
function askRomeFrom(trigger: Element | null): ((src: string) => void) | null {
  if (!trigger?.closest(`[${ASKS_PICTURES_ATTR}]`)) return null;
  return (src) => {
    const shown = Array.from(
      replyPictures(trigger).root?.querySelectorAll<HTMLElement>(`[${VIEWER_PICTURE_ATTR}]`) ?? [],
    ).find((picture) => picture.dataset.viewerSrc === src);
    const picture = shown ?? trigger;
    picture.scrollIntoView({ block: "nearest" });
    picture.dispatchEvent(new CustomEvent(ASK_PICTURE_EVENT, { bubbles: true, composed: true }));
  };
}

/** The file name at the end of `src`, without its query. */
function fileNameOf(src: string): string {
  return decodeURIComponent(src.split(/[?#]/)[0]?.split("/").at(-1) ?? "") || src;
}

/**
 * True inside a Markdown link. A tap on a linked picture belongs to the link,
 * so the picture does not open the viewer there.
 */
export const InsideLinkContext = createContext(false);

// A picture on this instance's asset routes loads as a thumbnail this wide.
// The viewer shows the original, or a large picture at 2048 until asked for
// the original (`viewer-sources`); Download saves the original.
const THUMBNAIL_WIDTH = 900;
// The narrowest width at which the instance sends the original of a picture it
// cannot shrink (thumbnail-response.ts); below it, it answers 404.
const ORIGINAL_FALLBACK_WIDTH = 900;
// How long a tap waits to learn the original's size before the viewer opens.
const OPEN_WAIT_MS = 400;

/**
 * Opens its picture in the viewer on a tap: over the chat, or in a window of
 * its own in a desktop app that has one. `src` is the original, which
 * Download saves; `thumbnail` is what `children` shows. The viewer swaps in
 * the original, or for a picture past `VIEWER_ORIGINAL_MAX_BYTES` its 2048
 * px version with a button for the original. A hover or press starts asking
 * the original's size, and a tap opens the viewer once it is known, or after
 * `OPEN_WAIT_MS` with the 2048 version. The viewer's component is stable for
 * one picture, so a streaming re-render does not remount an open viewer. It
 * downloads the original even while the viewer still shows the thumbnail.
 * `children` is the picture's `<img>`, which it marks, so the viewer can page
 * to the other pictures of the same message.
 */
export function ZoomableImage({
  src,
  alt,
  thumbnail,
  children,
}: {
  src: string;
  alt?: string;
  thumbnail: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const desktop = useDesktop();
  const trigger = useRef<HTMLImageElement>(null);
  const [zoomed, setZoomed] = useState(false);
  const opening = useRef(false);
  const view = useViewerSource(src);
  const zoomSrc = view.known ? view.shown : thumbnailSrc(src, VIEWER_LARGE_WIDTH);
  // One component for the picture's whole life, so a re-render, or a message
  // that moves its pictures while it streams, never remounts an open viewer.
  const latestSrc = useRef(src);
  latestSrc.current = src;
  const ZoomContent = useMemo(
    () =>
      function ReplyImagePreviewContent(props: PreviewContentProps) {
        return (
          <ImagePreviewContent
            {...props}
            inReply
            downloadSrc={latestSrc.current}
            pictures={() => replyPictures(trigger.current)}
            askRome={() => askRomeFrom(trigger.current)}
          />
        );
      },
    [],
  );
  const openWindow = async (): Promise<boolean> => {
    const bridge = desktopPictures();
    if (!bridge) return false;
    const { pictures, index } = replyPictures(trigger.current);
    try {
      await bridge.open({
        pictures: pictures.length > 0 ? pictures : [{ src, alt: alt ?? "" }],
        index,
        dark: document.documentElement.classList.contains("dark"),
        theme: document.documentElement.dataset.theme ?? "",
      });
      return true;
    } catch {
      return false;
    }
  };
  const open = async () => {
    if (opening.current) return;
    opening.current = true;
    if (!(await openWindow())) {
      await resolveViewerSource(src, OPEN_WAIT_MS);
      setZoomed(true);
    }
    opening.current = false;
  };
  const askSize = () => void resolveViewerSource(src);
  const marked = isValidElement(children)
    ? cloneElement(children as ReactElement<Record<string, unknown>>, {
        ref: trigger,
        [VIEWER_PICTURE_ATTR]: "",
        "data-viewer-src": src,
        "data-viewer-alt": alt ?? "",
        onPointerEnter: askSize,
        onPointerDown: askSize,
      })
    : children;
  return (
    <ControlledZoom
      isZoomed={zoomed}
      onZoomChange={(next) => (next ? void open() : setZoomed(false))}
      a11yNameButtonZoom={t("composer.previewImage")}
      a11yNameButtonUnzoom={t("composer.closeImagePreview")}
      classDialog="pending-image-preview"
      IconZoom={NoGlyph}
      IconUnzoom={X}
      ZoomContent={ZoomContent}
      zoomImg={zoomSrc === thumbnail ? undefined : { src: zoomSrc, alt }}
      canSwipeToUnzoom={false}
      zoomMargin={viewerMargin(desktop)}
    >
      {marked}
    </ControlledZoom>
  );
}

type ChatImageProps = ComponentPropsWithoutRef<"img"> & {
  node?: unknown;
  /** Replaces the wrapper's vertical margin, for a picture that sits in a row. */
  wrapperClassName?: string;
  /** The thumbnail width to ask the server for: one of `IMAGE_THUMBNAIL_WIDTHS`. */
  thumbnailWidth?: number;
  /** Sits on the picture's corner, as a reaction does, and takes no room. */
  badge?: ReactNode;
};

/**
 * A video or audio file in a chat message, with the browser's own controls.
 * Only its metadata loads until it plays. One that cannot be played, because
 * of a codec the browser lacks or a failed load, becomes a chip for the file,
 * so it can still be saved.
 */
export function ChatMedia({
  src: linked,
  kind,
  label,
}: {
  src: string;
  kind: "video" | "audio";
  label?: string;
}) {
  const [failed, setFailed] = useState(false);
  const shared = useSharedFile(linked);
  const src = shared?.contentUrl ?? linked;
  const name = label || shared?.name || fileNameOf(src);
  if (shared === null) return <UnsharedFile label={name} />;
  return (
    <div data-streamdown="media-wrapper" className="my-4 inline-block max-w-full">
      {failed ? (
        <FileChip href={src} label={name} />
      ) : kind === "video" ? (
        <video
          controls
          preload="metadata"
          src={src}
          aria-label={label}
          className="h-auto max-h-72 w-auto max-w-full rounded-8"
          onError={() => setFailed(true)}
        >
          {label}
        </video>
      ) : (
        <audio
          controls
          preload="metadata"
          src={src}
          aria-label={label}
          className="w-72 max-w-full"
          onError={() => setFailed(true)}
        >
          {label}
        </audio>
      )}
    </div>
  );
}

/**
 * A picture in a chat message, on a line of its own: text in the same Markdown
 * paragraph sits above or below it, never beside it. A tap opens the viewer,
 * which can also download it. Inside a link, the tap follows the link instead. The wrapper and image
 * keep Streamdown's `data-streamdown` hooks, so the kit's block spacing applies.
 * A picture that fails to load shows a line of text, not a broken icon.
 */
export function ChatImage({
  node: _node,
  src: linked,
  alt,
  className,
  wrapperClassName,
  thumbnailWidth = THUMBNAIL_WIDTH,
  badge,
  onError,
  ...props
}: ChatImageProps) {
  const { t } = useTranslation("chat");
  const [failedSrc, setFailedSrc] = useState<string>();
  const insideLink = useContext(InsideLinkContext);
  const shared = useSharedFile(linked);
  if (!linked) return null;
  const media = mediaKindOfSrc(linked);
  if (media) return <ChatMedia src={linked} kind={media} label={alt} />;
  if (shared === null) return <UnsharedFile label={alt || fileNameOf(linked)} />;
  const src = shared?.contentUrl ?? linked;
  const thumbnail = thumbnailSrc(src, thumbnailWidth);

  const image = (
    <img
      loading="lazy"
      decoding="async"
      {...props}
      src={thumbnail}
      alt={alt}
      data-streamdown="image"
      className={cn("h-auto max-h-72 w-auto max-w-full rounded-8 object-contain", className)}
      onError={(event) => {
        setFailedSrc(src);
        onError?.(event);
      }}
    />
  );

  return (
    <div
      data-streamdown="image-wrapper"
      className={cn(
        "my-4 block w-fit max-w-full",
        badge !== undefined && "relative",
        wrapperClassName,
      )}
    >
      {failedSrc === src &&
      thumbnail !== src &&
      thumbnailWidth < ORIGINAL_FALLBACK_WIDTH &&
      !insideLink ? (
        // A small tile's width answers 404 when the instance cannot shrink
        // the picture, such as one too large: the original stays one tap
        // away, as a file. At 900 the server sends the original itself, so a
        // failure there means the file is missing, and the text says so.
        <FileChip href={src} label={alt || fileNameOf(src)} />
      ) : failedSrc === src ? (
        <span
          data-streamdown="image-fallback"
          title={alt}
          className="text-ui italic text-muted-foreground"
        >
          {t("markdown.imageNotAvailable")}
        </span>
      ) : insideLink ? (
        image
      ) : (
        <ZoomableImage src={src} alt={alt} thumbnail={thumbnail}>
          {image}
        </ZoomableImage>
      )}
      {badge}
    </div>
  );
}
