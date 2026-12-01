import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { brokenAssetLinks, brokenAssetLinksMessage } from "./asset-links.js";

const STORED = "0123456789abcdef0123456789abcdef.png";
const MISSING = "fedcba9876543210fedcba9876543210.png";

describe("brokenAssetLinks", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "asset-links-"));
    await writeFile(join(dir, STORED), "png");
    await writeFile(join(dir, "pr2934-1-picker.png"), "png");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("passes a stored asset as an image, a link and a pictures line", async () => {
    const text = [
      `![shot](/api/assets/${STORED})`,
      `[file](</api/assets/${STORED}>)`,
      "```pictures grid",
      `![a](/api/assets/${STORED}?w=600) note`,
      "```",
    ].join("\n");
    expect(await brokenAssetLinks(text, dir)).toEqual([]);
  });

  it("names a hand-made file name, even when the file is in the folder", async () => {
    expect(await brokenAssetLinks("![x](/api/assets/pr2934-1-picker.png)", dir)).toEqual([
      "/api/assets/pr2934-1-picker.png",
    ]);
  });

  it("names a broken address inside a pictures block once", async () => {
    const text = [
      "```pictures grid",
      "![a](/api/assets/shot.png) one",
      "![b](/api/assets/shot.png) two",
      "```",
    ].join("\n");
    expect(await brokenAssetLinks(text, dir)).toEqual(["/api/assets/shot.png"]);
  });

  it("names a stored name with no file behind it", async () => {
    expect(await brokenAssetLinks(`![x](/api/assets/${MISSING})`, dir)).toEqual([
      `/api/assets/${MISSING}`,
    ]);
  });

  it("names a link planted in the folder, which the route does not serve", async () => {
    const planted = "00000000000000000000000000000000.png";
    await symlink(join(dir, STORED), join(dir, planted));
    expect(await brokenAssetLinks(`![x](/api/assets/${planted})`, dir)).toEqual([
      `/api/assets/${planted}`,
    ]);
  });

  it("skips addresses in code and in plain text", async () => {
    const text = [
      "Write `![x](/api/assets/shot.png)` and it fails.",
      "```md",
      "![x](/api/assets/shot.png)",
      "```",
      "The route is /api/assets/<id>.<ext>.",
    ].join("\n");
    expect(await brokenAssetLinks(text, dir)).toEqual([]);
  });

  it("skips indented code and code fenced inside a quote", async () => {
    const text = [
      "An example:",
      "",
      "    ![shot](/api/assets/shot.png)",
      "",
      "> ```md",
      "> ![shot](/api/assets/shot.png)",
      "> ```",
    ].join("\n");
    expect(await brokenAssetLinks(text, dir)).toEqual([]);
  });

  it("names a broken picture inside a quote or a list", async () => {
    const text = "> ![a](/api/assets/a.png)\n\n- [b](/api/assets/b.png)";
    expect(await brokenAssetLinks(text, dir)).toEqual(["/api/assets/a.png", "/api/assets/b.png"]);
  });

  it("skips outside addresses", async () => {
    expect(await brokenAssetLinks("![x](https://example.com/api/assets/a.png)", dir)).toEqual([]);
  });
});

describe("brokenAssetLinksMessage", () => {
  it("names the links and the fix", () => {
    const message = brokenAssetLinksMessage(["/api/assets/a.png"]);
    expect(message).toContain("/api/assets/a.png opens no file");
    expect(message).toContain("core:show_file");
    expect(message).toContain("rome-node cp");
  });
});
