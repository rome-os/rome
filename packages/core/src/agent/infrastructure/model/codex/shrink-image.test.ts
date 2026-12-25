import { randomBytes } from "node:crypto";
import { describe, expect, it } from "@rstest/core";
import sharp from "sharp";
import { SHRINK_IMAGE_ABOVE_BYTES, shrinkRequestImages } from "./shrink-image.js";

/** A noise PNG well over the shrink threshold, as a data URL. */
async function largePngDataUrl(width = 3000, height = 2000): Promise<string> {
  const png = await sharp(randomBytes(width * height * 3), {
    raw: { width, height, channels: 3 },
  })
    .png()
    .toBuffer();
  expect(png.byteLength).toBeGreaterThan(SHRINK_IMAGE_ABOVE_BYTES);
  return `data:image/png;base64,${png.toString("base64")}`;
}

function encode(value: unknown): ArrayBuffer {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function imageOf(dataUrl: string): Buffer {
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

describe("shrinkRequestImages", () => {
  it("shrinks large images in messages and tool outputs and keeps the rest of the request", async () => {
    const photo = await largePngDataUrl();
    const screenshot = await largePngDataUrl(2400, 1800);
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
    const shrunkPhoto: string = sent.input[0].content[1].image_url;
    const shrunkScreenshot: string = sent.input[1].output[0].image_url;
    for (const [shrunk, original] of [
      [shrunkPhoto, photo],
      [shrunkScreenshot, screenshot],
    ]) {
      expect(shrunk.startsWith("data:image/webp;base64,")).toBe(true);
      expect(shrunk.length).toBeLessThan(original.length);
    }
    const meta = await sharp(imageOf(shrunkPhoto)).metadata();
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBe(2048);
    expect(sent.input[0].content[2].image_url).toBe(small);
    expect(sent.input[1].output[0].detail).toBe("original");
    expect(sent.model).toBe("gpt-6.1-sol");
  });

  it("sends the same shrunk image each time the thread repeats it", async () => {
    const photo = await largePngDataUrl();
    const request = encode({ input: [{ type: "input_image", image_url: photo }] });
    const first = await shrinkRequestImages(request);
    const second = await shrinkRequestImages(request);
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
