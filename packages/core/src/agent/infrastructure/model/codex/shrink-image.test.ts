import { randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";
import { describe, expect, it } from "@rstest/core";
import sharp from "sharp";
import {
  conversionQueue,
  fitImageBudget,
  imagesShrunk,
  SHRINK_IMAGE_ABOVE_BYTES,
  shrinkImage,
  shrinkRequestImages,
} from "./shrink-image.js";

/** A noise PNG, which compresses badly, so it is over the threshold. */
async function noisePng(width: number, height: number): Promise<Buffer> {
  const png = await sharp(randomBytes(width * height * 3), {
    raw: { width, height, channels: 3 },
  })
    .png()
    .toBuffer();
  expect(png.byteLength).toBeGreaterThan(SHRINK_IMAGE_ABOVE_BYTES);
  return png;
}

function dataUrl(png: Buffer): string {
  return `data:image/png;base64,${png.toString("base64")}`;
}

function encode(value: unknown): ArrayBuffer {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function imageOf(url: string): Buffer {
  return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
}

/** `png` with an `acTL` chunk after its IHDR, which makes it an animated PNG. */
function withAnimationControl(png: Buffer): Buffer {
  const data = Buffer.alloc(8);
  data.writeUInt32BE(2, 0);
  const typeAndData = Buffer.concat([Buffer.from("acTL", "latin1"), data]);
  const chunk = Buffer.alloc(12 + data.byteLength);
  chunk.writeUInt32BE(data.byteLength, 0);
  typeAndData.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typeAndData), 8 + data.byteLength);
  // Signature (8) + IHDR (12 + 13).
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}

describe("fitImageBudget", () => {
  it("keeps an image that fits Codex's budget at its size", () => {
    expect(fitImageBudget(2880, 1800)).toEqual({ width: 2880, height: 1800 });
    expect(fitImageBudget(100, 100)).toEqual({ width: 100, height: 100 });
  });

  it("fits a long page to 6000 px, so its text stays readable", () => {
    expect(fitImageBudget(1170, 8000)).toEqual({ width: 877, height: 6000 });
  });

  it("fits a large photo to 10,000 patches of 32 px", () => {
    const { width, height } = fitImageBudget(4032, 3024);
    const patches = Math.ceil(width / 32) * Math.ceil(height / 32);
    expect(patches).toBeLessThanOrEqual(10_000);
    expect(patches).toBeGreaterThan(9_700);
    expect(width / height).toBeCloseTo(4032 / 3024, 2);
  });
});

describe("shrinkImage", () => {
  it("leaves a WebP within the budget as it is, so a compaction's images are not encoded again", async () => {
    const webp = await sharp(await noisePng(1200, 900))
      .webp({ quality: 100 })
      .toBuffer();
    expect(webp.byteLength).toBeGreaterThan(SHRINK_IMAGE_ABOVE_BYTES);
    await expect(shrinkImage(webp)).resolves.toBeNull();
  });

  it("runs two conversions at a time and queues the rest", async () => {
    const pngs = await Promise.all(Array.from({ length: 5 }, () => noisePng(500, 400)));
    const shrinking = pngs.map((png) => shrinkImage(png));
    expect(conversionQueue()).toEqual({ running: 2, waiting: 3 });
    const shrunk = await Promise.all(shrinking);
    expect(shrunk.every((url) => url?.startsWith("data:image/webp"))).toBe(true);
    expect(conversionQueue()).toEqual({ running: 0, waiting: 0 });
  });

  it("sends an animated PNG as it is", async () => {
    const png = await noisePng(600, 400);
    await expect(shrinkImage(png)).resolves.not.toBeNull();
    await expect(shrinkImage(withAnimationControl(png))).resolves.toBeNull();
  });
});

describe("shrinkRequestImages", () => {
  it("re-encodes large images in messages and tool outputs and keeps the rest of the request", async () => {
    const photo = dataUrl(await noisePng(3000, 2000));
    const screenshot = dataUrl(await noisePng(1200, 900));
    const small = "data:image/png;base64,iVBORw0KGgo=";
    const request = {
      model: "gpt-6.1-sol",
      input: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "look" },
            { type: "input_image", image_url: photo },
            { type: "input_image", image_url: small },
          ],
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_1",
          output: [{ type: "input_image", image_url: screenshot, detail: "original" }],
        },
      ],
    };

    const rewritten = await shrinkRequestImages(encode(request));

    expect(rewritten).not.toBeNull();
    const sent = JSON.parse(rewritten!);
    const sentPhoto: string = sent.input[0].content[1].image_url;
    const sentScreenshot: string = sent.input[1].output[0].image_url;
    for (const [shrunk, original] of [
      [sentPhoto, photo],
      [sentScreenshot, screenshot],
    ]) {
      expect(shrunk.startsWith("data:image/webp;base64,")).toBe(true);
      expect(shrunk.length).toBeLessThan(original.length);
    }
    // Within Codex's budget, so only the encoding changes.
    const meta = await sharp(imageOf(sentPhoto)).metadata();
    expect([meta.width, meta.height]).toEqual([3000, 2000]);
    expect(sent.input[0].content[2].image_url).toBe(small);
    expect(sent.input[1].output[0].detail).toBe("original");
    expect(sent.model).toBe("gpt-6.1-sol");
  });

  it("shrinks each image of a thread once, however many the thread holds", async () => {
    const urls = await Promise.all(
      Array.from({ length: 33 }, async () => dataUrl(await noisePng(500, 400))),
    );
    const request = encode({
      input: urls.map((url) => ({ type: "input_image", image_url: url })),
    });
    const before = imagesShrunk();
    const first = await shrinkRequestImages(request);
    expect(imagesShrunk() - before).toBe(33);
    const second = await shrinkRequestImages(request);
    expect(imagesShrunk() - before).toBe(33);
    expect(second).toBe(first);
  });

  it("leaves a request alone when it has nothing to shrink", async () => {
    const large = "x".repeat(SHRINK_IMAGE_ABOVE_BYTES * 2);
    await expect(shrinkRequestImages(encode({ input: "hello" }))).resolves.toBeNull();
    await expect(
      shrinkRequestImages(encode({ input: [{ type: "input_text", text: large }] })),
    ).resolves.toBeNull();
    // Large, but not a picture sharp can read.
    await expect(
      shrinkRequestImages(
        encode({ input: [{ type: "input_image", image_url: `data:image/png;base64,${large}` }] }),
      ),
    ).resolves.toBeNull();
    await expect(
      shrinkRequestImages(
        new TextEncoder().encode(`{"input_image" ${large}`).buffer as ArrayBuffer,
      ),
    ).resolves.toBeNull();
  });
});
