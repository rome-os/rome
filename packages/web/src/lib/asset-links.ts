import { splitUploads } from "@rome/api-types/chat-file-links";
import { describeFile, type FileKind } from "@rome/api-types/file-kinds";
import { getInternalRawPath, isInternalHref } from "./internal-href";

/** What a file shows as in chat, by its extension: the server's `describeFile` rule. */
export function assetKind(extension: string): FileKind {
  return describeFile(`file.${extension}`).kind;
}

/** The kind of media a `src` plays as, ignoring its query, or null for anything else. */
export function mediaKindOfSrc(src: string): "video" | "audio" | null {
  const path = src.split(/[?#]/)[0] ?? "";
  const extension = /\.([a-z0-9]{1,8})$/i.exec(path)?.[1];
  const kind = extension ? assetKind(extension) : null;
  return kind === "video" || kind === "audio" ? kind : null;
}

const ASSET_PATH = /^\/api\/assets\/[0-9a-f]{32}\.([a-z0-9]{1,8})$/;

/**
 * A link to a file in the asset store (`/api/assets/<id>.<ext>`, relative or
 * on this origin), as its path and kind; null for any other href.
 */
export function parseAssetHref(href: string | undefined): { path: string; kind: FileKind } | null {
  if (!isInternalHref(href)) return null;
  const raw = getInternalRawPath(href);
  if (raw === null) return null;
  const path = raw.split(/[?#]/)[0] ?? "";
  const match = ASSET_PATH.exec(path);
  return match ? { path: raw, kind: assetKind(match[1] ?? "") } : null;
}

export interface UploadLink {
  /** The name the guardian uploaded; it labels the file. */
  label: string;
  /** `/api/assets/<id>.<ext>` */
  url: string;
  kind: FileKind;
}

/** {@link splitUploads}, each file with the kind its address says. */
export function splitUploadLines(text: string): { text: string; uploads: UploadLink[] } {
  const split = splitUploads(text);
  return {
    text: split.text,
    uploads: split.uploads.map(({ name, url }) => ({
      label: name,
      url,
      kind: assetKind(url.slice(url.lastIndexOf(".") + 1)),
    })),
  };
}

const ASSET_SRC = /^\/api\/(?:(?:projects|memory)\/asset(?:[/?]|$)|assets\/)/;
// A shared page's files resize too, but are not this instance's own pictures.
const SHARED_ASSET_SRC = /^\/api\/share\/[^/?#]+\/(?:projects\/asset(?:[/?]|$)|files\/)/;

/** `src` as a path on this instance, when it is one: relative, or absolute on this origin. */
function instancePath(src: string): string | null {
  if (!isInternalHref(src)) return null;
  return getInternalRawPath(src);
}

/** Whether `src` is on this instance's asset routes, where the server can resize a picture. */
export function isAssetSrc(src: string): boolean {
  const path = instancePath(src);
  return path !== null && ASSET_SRC.test(path);
}

/** Whether the server can resize the picture at `src`: one of its own, or one a share page shows. */
export function isResizableSrc(src: string): boolean {
  const path = instancePath(src);
  return path !== null && (ASSET_SRC.test(path) || SHARED_ASSET_SRC.test(path));
}

/**
 * `src` asking the server for a thumbnail `width` pixels wide, or `src` itself
 * when it is not an asset route or already names a width.
 */
export function thumbnailSrc(src: string, width: number): string {
  if (!isResizableSrc(src) || /[?&]w=/.test(src)) return src;
  const hashAt = src.indexOf("#");
  const path = hashAt < 0 ? src : src.slice(0, hashAt);
  const hash = hashAt < 0 ? "" : src.slice(hashAt);
  return `${path}${path.includes("?") ? "&" : "?"}w=${width}${hash}`;
}
