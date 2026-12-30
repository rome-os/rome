import { fileOfChatLink } from "@rome/api-types/chat-file-links";
import { uploadFileName } from "@rome/api-types/uploads";
import { isInternalHref } from "@/lib/internal-href";
import { VIEWER_PICTURE_ATTR } from "@/lib/reply-pictures";
import type { DraftComment, PictureQuoteSource } from "./reply-draft";

/*
 * Ask Rome on a picture (docs/domains/chats.md#comment). The comment keeps the
 * picture's address, and the send loads the picture from it and attaches it as
 * a file, so the agent reads the picture itself and every client shows it as
 * any attachment.
 */

/** Fired on a picture, and bubbling, to open Ask Rome's card on it, as its viewer's button does. */
export const ASK_PICTURE_EVENT = "rome:ask-picture";
/** Marks a transcript whose pictures take Ask Rome, so their viewer offers it too. */
export const ASKS_PICTURES_ATTR = "data-asks-pictures";

/** The types agents read as pictures. Any other is sent as a PNG. */
const READABLE = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);
const MAX_NAME = 60;
/** The width a drawing without a size of its own, as an SVG may be, is sent at. */
const DRAWN_WIDTH = 1200;
/** The most bytes of a picture without an address the draft keeps as they are, and the size a larger one is redrawn at. */
const MAX_KEPT_BYTES = 2 * 1024 * 1024;
const KEPT_SIDE = 2000;

/** The picture under `target`, also through the button its viewer lays over it. */
export function pictureAt(target: EventTarget | null | undefined): HTMLImageElement | null {
  const element = target as Element | null;
  if (typeof element?.closest !== "function") return null;
  if (element.tagName === "IMG") return element as HTMLImageElement;
  return (
    element
      .closest("[data-rmiz]")
      ?.querySelector<HTMLImageElement>(`img[${VIEWER_PICTURE_ATTR}]`) ?? null
  );
}

/** What a comment calls `image`: its description, else its file's name, without the extension. */
export function pictureName(image: HTMLImageElement, src: string): string {
  let file = "";
  try {
    const url = new URL(src, window.location.href);
    if (/^https?:$/.test(url.protocol)) {
      file = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    }
  } catch {
    // An address that does not parse names no file.
  }
  const base = (text: string) =>
    text
      .replace(/\.[a-z0-9]{1,5}$/i, "")
      .replace(/[\p{Cc}<>:"/\\|?*[\]]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  // A stored file is named by its random id, which says nothing.
  const said = (text: string) => (/^[0-9a-f]{32}(?:\.|$)/.test(text) ? "" : base(text));
  const name = said(image.dataset.viewerAlt ?? image.alt) || said(file) || "picture";
  return [...name].slice(0, MAX_NAME).join("").trim();
}

/** `image` as a comment keeps it, by its original's address where its viewer names one. */
export function pictureSource(image: HTMLImageElement): PictureQuoteSource | null {
  const src = image.dataset.viewerSrc || image.currentSrc || image.src;
  return src ? { src } : null;
}

/**
 * `picture` with an address that outlives its page: a `blob:` one ends with
 * the page that made it, so it becomes the picture's own bytes. The draft
 * keeps those bytes and is stored at each edit, so a large picture is redrawn
 * smaller.
 */
export async function keptPicture(picture: PictureQuoteSource): Promise<PictureQuoteSource> {
  if (!/^(?:data|blob):/.test(picture.src)) return picture;
  const whole = await (await fetch(picture.src)).blob();
  const large = whole.size > MAX_KEPT_BYTES;
  if (!large && picture.src.startsWith("data:")) return picture;
  const blob = large ? await redrawn(whole, "image/jpeg", KEPT_SIDE) : whole;
  const src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return { src };
}

/** `blob` drawn anew as `type`, at most `side` pixels each way. */
async function redrawn(blob: Blob, type: string, side = Number.POSITIVE_INFINITY): Promise<Blob> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const width = image.naturalWidth || DRAWN_WIDTH;
    const height = image.naturalHeight || DRAWN_WIDTH;
    const scale = Math.min(1, side / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (context && type === "image/jpeg") {
      // A JPEG has no transparency, which would come out black.
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context?.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) =>
      canvas.toBlob((drawn) => (drawn ? resolve(drawn) : reject(new Error("not drawn"))), type),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * The picture's bytes, in a type agents read. Rejects when it cannot be loaded.
 * Read anew each time: a file at one address may have changed since.
 */
export async function loadPicture(
  { src }: PictureQuoteSource,
  signal?: AbortSignal,
): Promise<Blob> {
  // Another site's picture shows here, but a page may not read its bytes, so Rome does.
  const own = /^(?:data|blob):/.test(src) || isInternalHref(src);
  const response = await fetch(own ? src : `/api/picture?url=${encodeURIComponent(src)}`, {
    signal,
  });
  if (!response.ok) throw new Error(`Picture answered ${response.status}`);
  const blob = await response.blob();
  if (!blob.type.startsWith("image/")) throw new Error("Not a picture");
  return READABLE.has(blob.type) ? blob : redrawn(blob, "image/png");
}

/**
 * The files `comments` on pictures send, and the comments naming each picture
 * as its file is named, apart from every other file of the message. `signal`
 * stops the loads.
 */
export async function attachPictures(
  comments: DraftComment[],
  names: string[],
  signal?: AbortSignal,
): Promise<{ comments: DraftComment[]; files: File[] }> {
  const taken = new Set(names.map(uploadFileName));
  const files: File[] = [];
  const blobs = await Promise.all(
    comments.map(({ picture }) => picture && loadPicture(picture, signal)),
  );
  const named = comments.map((comment, index) => {
    const blob = blobs[index];
    if (!blob) return comment;
    const base = comment.quotes[0]?.quote || "picture";
    const extension = READABLE.get(blob.type) ?? "png";
    let name = uploadFileName(`${base}.${extension}`);
    for (let n = 2; taken.has(name); n++) name = uploadFileName(`${base} ${n}.${extension}`);
    taken.add(name);
    files.push(new File([blob], name, { type: blob.type }));
    return { ...comment, quotes: comment.quotes.map((quote) => ({ ...quote, quote: name })) };
  });
  return { comments: named, files };
}

/** Where a picture of the chat is, as the message links it; null for one that is only bytes. */
export function pictureHref({ src }: PictureQuoteSource): string | null {
  if (/^(?:data|blob):/.test(src)) return null;
  return fileOfChatLink(src, window.location.host)?.replace(/[%#?]/g, encodeURIComponent) ?? src;
}
