import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";

const electron = rs.hoisted(() => ({
  onCreated: undefined as ((event: unknown, contents: unknown) => void) | undefined,
  buildFromTemplate: rs.fn(),
  popup: rs.fn(),
  writeText: rs.fn(async () => {}),
}));

rs.mock("electron", () => ({
  app: {
    on: (_name: string, listener: typeof electron.onCreated) => {
      electron.onCreated = listener;
    },
  },
  BrowserWindow: { fromWebContents: () => null },
  clipboard: { writeText: electron.writeText },
  Menu: { buildFromTemplate: electron.buildFromTemplate },
}));
rs.mock("./logger", () => ({ createLogger: () => ({ warn: rs.fn() }) }));

import { contextMenuItems, originalPicture, setupContextMenu } from "./context-menu";

const ROME = "https://ray.romeos.cc";

const contents = {
  cut: rs.fn(),
  copy: rs.fn(),
  paste: rs.fn(),
  copyImageAt: rs.fn(),
  downloadURL: rs.fn(),
  mainFrame: { processId: 1 } as Electron.WebFrameMain,
};

function params(patch: Partial<Electron.ContextMenuParams> = {}): Electron.ContextMenuParams {
  return {
    x: 12,
    y: 34,
    frame: { processId: 1 },
    pageURL: `${ROME}/chat/c1`,
    linkURL: "",
    srcURL: "",
    mediaType: "none",
    hasImageContents: false,
    isEditable: false,
    selectionText: "",
    editFlags: { canCut: false, canCopy: false, canPaste: true },
    ...patch,
  } as Electron.ContextMenuParams;
}

const picture = {
  mediaType: "image" as const,
  hasImageContents: true,
  srcURL: `${ROME}/api/assets/a.png?w=900`,
};

const items = (patch?: Partial<Electron.ContextMenuParams>) =>
  contextMenuItems(contents, params(patch), "en");
const labels = (patch?: Partial<Electron.ContextMenuParams>) =>
  items(patch).map((item) => (item.type === "separator" ? "—" : item.label));
/** Chooses the item labelled `label`. */
const choose = (label: string, patch: Partial<Electron.ContextMenuParams>) => {
  const click = items(patch).find((item) => item.label === label)?.click as
    | (() => void)
    | undefined;
  click?.();
};

beforeEach(() => {
  rs.clearAllMocks();
});

describe("contextMenuItems", () => {
  it("copies the picture under the pointer and saves its original", () => {
    expect(labels(picture)).toEqual(["Copy Image", "Save Image As…"]);
    choose("Copy Image", picture);
    expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34);
    choose("Save Image As…", picture);
    expect(contents.downloadURL).toHaveBeenCalledWith(`${ROME}/api/assets/a.png`);
  });

  it("offers no Copy Image where Electron cannot reach the picture", () => {
    const frame = { processId: 2 } as Electron.WebFrameMain;
    expect(labels({ ...picture, frame })).toEqual(["Save Image As…"]);
    expect(labels({ ...picture, frame: null })).toEqual(["Save Image As…"]);
  });

  it("offers no Save for a picture whose address Chromium left out", () => {
    expect(labels({ ...picture, srcURL: "" })).toEqual(["Copy Image"]);
    const linked = { ...picture, srcURL: "", frame: null, linkURL: "https://example.com/x" };
    expect(labels(linked)).toEqual(["Copy Link"]);
  });

  it("offers nothing for a picture that did not load", () => {
    expect(labels({ ...picture, hasImageContents: false })).toEqual([]);
  });

  it("copies a link's address, apart from the picture inside it", () => {
    const linked = { ...picture, linkURL: "https://example.com/x" };
    expect(labels(linked)).toEqual(["Copy Link", "—", "Copy Image", "Save Image As…"]);
    choose("Copy Link", linked);
    expect(electron.writeText).toHaveBeenCalledWith("https://example.com/x");
  });

  it("offers Copy for selected text, and nothing without a selection", () => {
    expect(labels({ selectionText: "hello" })).toEqual(["Copy"]);
    expect(labels({ selectionText: " \n" })).toEqual([]);
  });

  it("offers a text field what it can do now", () => {
    expect(items({ isEditable: true })).toMatchObject([
      { label: "Cut", enabled: false },
      { label: "Copy", enabled: false },
      { label: "Paste", enabled: true },
    ]);
  });
});

describe("originalPicture", () => {
  it.each([
    [
      `${ROME}/api/projects/asset/a.png?path=p%2Fa.png&w=900`,
      `${ROME}/api/projects/asset/a.png?path=p%2Fa.png`,
    ],
    [
      `${ROME}/api/chat/sessions/c1/outputs/o1/thumbnail?w=160`,
      `${ROME}/api/chat/sessions/c1/outputs/o1/content`,
    ],
    [`${ROME}/api/apps/photos/a.png?w=900`, `${ROME}/api/apps/photos/a.png?w=900`],
    ["https://example.com/api/assets/a.png?w=900", "https://example.com/api/assets/a.png?w=900"],
    ["data:image/png;base64,AA==", "data:image/png;base64,AA=="],
  ])("%s", (src, original) => {
    expect(originalPicture(src, `${ROME}/chat/c1`)).toBe(original);
  });

  it("knows a thumbnail in the picture window", () => {
    expect(
      originalPicture(
        "rome-pictures://app/api/assets/a.png?w=2048",
        "rome-pictures://app/pictures.html#x",
      ),
    ).toBe("rome-pictures://app/api/assets/a.png");
  });
});

it("opens a menu in the app's language, and none where there is nothing to offer", () => {
  electron.buildFromTemplate.mockReturnValue({ popup: electron.popup });
  setupContextMenu(() => "zh-Hans");
  const page = Object.assign(new EventEmitter(), contents);
  electron.onCreated?.({}, page);

  page.emit("context-menu", {}, params());
  expect(electron.popup).not.toHaveBeenCalled();

  page.emit("context-menu", {}, params(picture));
  expect(electron.buildFromTemplate.mock.calls[0]?.[0]).toMatchObject([
    { label: "复制图片" },
    { label: "图片存储为…" },
  ]);
  expect(electron.popup).toHaveBeenCalledTimes(1);
});
