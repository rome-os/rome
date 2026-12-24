import { describe, expect, it } from "@rstest/core";
import sharp from "sharp";
import { ICON_MARK_SIZE, renderIconMark } from "./icon-mark.js";

const svg = (body: string) => ({
  mime: "image/svg+xml",
  bytes: Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">${body}</svg>`,
    "utf8",
  ),
});

/** The mark's alpha at a point, each axis from 0 to 1, checking it is black. */
async function read(mark: Buffer) {
  const { data, info } = await sharp(mark)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  expect([info.width, info.height]).toEqual([ICON_MARK_SIZE, ICON_MARK_SIZE]);
  return (x: number, y: number) => {
    const at = (Math.floor(y * info.height) * info.width + Math.floor(x * info.width)) * 4;
    expect([data[at], data[at + 1], data[at + 2]]).toEqual([0, 0, 0]);
    return data[at + 3];
  };
}

const PLUS = (color: string) => `<path d="M12 8v8M8 12h8" stroke="${color}" stroke-width="2"/>`;

describe("renderIconMark", () => {
  it.each([
    ["a light tile", '<rect width="24" height="24" rx="5.5" fill="#e6f0ff"/>', "#d96a7a"],
    ["a dark tile", '<rect width="24" height="24" rx="5.5" fill="#111"/>', "#4f8"],
    [
      "a gradient tile",
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#ff7a3d"/><stop offset="1" stop-color="#e03e1a"/></linearGradient></defs><rect width="24" height="24" rx="5.5" fill="url(#g)"/>',
      "#fff",
    ],
    ["a round tile", '<circle cx="12" cy="12" r="11" fill="#fa0"/>', "#fff"],
    ["no tile", "", "#d96a7a"],
  ])("keeps only the glyph, cropped to one size, on %s", async (_, tile, color) => {
    const alpha = await read(await renderIconMark(svg(tile + PLUS(color))));
    expect(alpha(0.5, 0.5)).toBe(255);
    // The plus reaches the mark's edges, though it is a third of the icon.
    expect(alpha(0.5, 0.12)).toBe(255);
    expect(alpha(0.12, 0.5)).toBe(255);
    expect(alpha(0.25, 0.25)).toBe(0);
    expect(alpha(0.01, 0.01)).toBe(0);
  });

  it("keeps a paler stroke at the glyph's edge", async () => {
    const icon = svg(
      '<rect width="24" height="24" fill="#fff"/><path d="M6 8h12" stroke="#000" stroke-width="2"/><path d="M6 16h12" stroke="#a6a6a6" stroke-width="2"/>',
    );
    const alpha = await read(await renderIconMark(icon));
    expect(alpha(0.5, 0.21)).toBe(255);
    expect(alpha(0.5, 0.79)).toBeGreaterThan(60);
  });

  it("reads a PNG icon", async () => {
    const { bytes } = svg(`<rect width="24" height="24" fill="#e6f0ff"/>${PLUS("#d96a7a")}`);
    const png = await sharp(bytes, { density: 288 }).png().toBuffer();
    const alpha = await read(await renderIconMark({ mime: "image/png", bytes: png }));
    expect(alpha(0.5, 0.5)).toBe(255);
    expect(alpha(0.25, 0.25)).toBe(0);
  });

  it("gives the plain app window when the icon has no glyph or cannot be read", async () => {
    const flat = await renderIconMark(svg('<rect width="24" height="24" fill="red"/>'));
    const empty = await renderIconMark(svg(""));
    const broken = await renderIconMark({ mime: "image/png", bytes: Buffer.from("no") });
    expect(empty.equals(flat)).toBe(true);
    expect(broken.equals(flat)).toBe(true);
    const alpha = await read(flat);
    expect(alpha(0.5, 0.34)).toBeGreaterThan(200);
  });
});
