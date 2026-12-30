import { app, BrowserWindow, clipboard, Menu, type WebContents } from "electron";
import type { DesktopLocale } from "./locale";
import { createLogger } from "./logger";

const log = createLogger("context-menu");

const en = {
  cut: "Cut",
  copy: "Copy",
  paste: "Paste",
  copyImage: "Copy Image",
  saveImage: "Save Image As…",
  copyLink: "Copy Link",
};

const messages: Record<DesktopLocale, typeof en> = {
  en,
  "zh-Hans": {
    cut: "剪切",
    copy: "复制",
    paste: "粘贴",
    copyImage: "复制图片",
    saveImage: "图片存储为…",
    copyLink: "复制链接",
  },
  "zh-Hant": {
    cut: "剪下",
    copy: "拷貝",
    paste: "貼上",
    copyImage: "拷貝圖片",
    saveImage: "儲存圖片為…",
    copyLink: "拷貝連結",
  },
  ja: {
    cut: "カット",
    copy: "コピー",
    paste: "ペースト",
    copyImage: "画像をコピー",
    saveImage: "画像を別名で保存…",
    copyLink: "リンクをコピー",
  },
};

/** The routes whose pictures `thumbnailSrc` in packages/web asks for with a width, `w`. */
const RESIZED_PATH = /^\/api\/(?:(?:projects|memory)\/asset|assets|share)(?:\/|$)/;

/** A chat output's thumbnail, whose original is the output's `content`. */
const OUTPUT_THUMBNAIL_PATH = /^(\/api\/chat\/sessions\/[^/]+\/outputs\/[^/]+)\/thumbnail$/;

/** The address of the original of a picture the page at `pageURL` shows as a thumbnail. */
export function originalPicture(srcURL: string, pageURL: string): string {
  if (!URL.canParse(srcURL) || !URL.canParse(pageURL)) return srcURL;
  const src = new URL(srcURL);
  const page = new URL(pageURL);
  // Not `origin`, which is "null" for the picture window's own scheme.
  if (src.protocol !== page.protocol || src.host !== page.host) return srcURL;
  const output = OUTPUT_THUMBNAIL_PATH.exec(src.pathname)?.[1];
  if (output) src.pathname = `${output}/content`;
  else if (!RESIZED_PATH.test(src.pathname) || !src.searchParams.has("w")) return srcURL;
  src.searchParams.delete("w");
  return src.href;
}

function copyText(text: string): void {
  clipboard.writeText(text).catch((error: unknown) => {
    log.warn(`Could not copy a link: ${String(error)}`);
  });
}

export function contextMenuItems(
  contents: Pick<
    WebContents,
    "cut" | "copy" | "paste" | "copyImageAt" | "downloadURL" | "mainFrame"
  >,
  params: Electron.ContextMenuParams,
  locale: DesktopLocale,
): Electron.MenuItemConstructorOptions[] {
  const t = messages[locale];
  const { editFlags } = params;
  const groups: Electron.MenuItemConstructorOptions[][] = [];

  if (params.linkURL) groups.push([{ label: t.copyLink, click: () => copyText(params.linkURL) }]);

  if (params.mediaType === "image" && params.hasImageContents) {
    // copyImageAt looks only in the main frame's process, so it copies nothing
    // from a sandboxed or cross-site frame, such as an HTML file's preview.
    const reachable = params.frame?.processId === contents.mainFrame.processId;
    const group: Electron.MenuItemConstructorOptions[] = [];
    if (reachable)
      group.push({
        label: t.copyImage,
        click: () => contents.copyImageAt(params.x, params.y),
      });
    // Chromium leaves out an address that is too long, such as a large `data:` one.
    if (params.srcURL)
      group.push({
        label: t.saveImage,
        click: () => contents.downloadURL(originalPicture(params.srcURL, params.pageURL)),
      });
    if (group.length > 0) groups.push(group);
  }

  if (params.isEditable)
    groups.push([
      { label: t.cut, enabled: editFlags.canCut, click: () => contents.cut() },
      { label: t.copy, enabled: editFlags.canCopy, click: () => contents.copy() },
      { label: t.paste, enabled: editFlags.canPaste, click: () => contents.paste() },
    ]);
  else if (params.selectionText.trim())
    groups.push([{ label: t.copy, click: () => contents.copy() }]);

  return groups.flatMap((group, index) =>
    index === 0 ? group : [{ type: "separator" as const }, ...group],
  );
}

/**
 * Gives every window opened after this call the right-click menu a browser has.
 * Where a page opens its own menu it prevents the default, and Chromium then
 * sends no `context-menu`, so the two never show together.
 */
export function setupContextMenu(locale: () => DesktopLocale): void {
  app.on("web-contents-created", (_event, contents) => {
    contents.on("context-menu", (_menuEvent, params) => {
      const items = contextMenuItems(contents, params, locale());
      if (items.length === 0) return;
      Menu.buildFromTemplate(items).popup({
        window: BrowserWindow.fromWebContents(contents) ?? undefined,
      });
    });
  });
}
