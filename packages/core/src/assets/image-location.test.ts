import { describe, expect, it } from "@rstest/core";
import sharp from "sharp";
import { withoutLocation } from "./image-location.js";

// 37°46'30" as three TIFF rationals, the way sharp writes them.
const LATITUDE = "37/1 46/1 30/1";
const EXIF = {
  IFD0: { Make: "RomeCam", Model: "Test 1" },
  IFD2: { DateTimeOriginal: "2026:12:05 09:30:00" },
  IFD3: { GPSLatitudeRef: "N", GPSLatitude: LATITUDE },
};
const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="37,46.5N"/></rdf:RDF></x:xmpmeta>`;

/** The latitude's rationals as stored, in either byte order. */
function holdsLatitude(bytes: Buffer): boolean {
  const values = [37, 1, 46, 1, 30, 1];
  const big = Buffer.alloc(24);
  const little = Buffer.alloc(24);
  values.forEach((value, i) => {
    big.writeUInt32BE(value, i * 4);
    little.writeUInt32LE(value, i * 4);
  });
  return bytes.includes(big) || bytes.includes(little);
}

async function picture(format: "jpeg" | "png" | "webp", xmp = false): Promise<Buffer> {
  let image = sharp({
    create: { width: 64, height: 48, channels: 3, background: "#3366aa" },
  }).withExif(EXIF);
  if (xmp) image = image.withXmp(XMP);
  return image.toFormat(format).toBuffer();
}

describe("withoutLocation", () => {
  it.each([
    "jpeg",
    "png",
    "webp",
  ] as const)("takes the GPS position out of a %s and keeps the rest", async (format) => {
    const original = await picture(format);
    expect(holdsLatitude(original)).toBe(true);

    const cleaned = withoutLocation(original);

    expect(holdsLatitude(cleaned)).toBe(false);
    expect(cleaned.length).toBe(original.length);
    expect(cleaned.includes("RomeCam")).toBe(true);
    expect(cleaned.includes("2026:12:05 09:30:00")).toBe(true);
    const [before, after] = await Promise.all(
      [original, cleaned].map((bytes) => sharp(bytes).raw().toBuffer()),
    );
    expect(after.equals(before)).toBe(true);
  });

  it.each([
    "jpeg",
    "png",
    "webp",
  ] as const)("removes XMP that names a GPS field from a %s", async (format) => {
    const original = await picture(format, true);
    expect(original.includes("exif:GPSLatitude")).toBe(true);

    const cleaned = withoutLocation(original);

    expect(cleaned.includes("exif:GPSLatitude")).toBe(false);
    expect((await sharp(cleaned).metadata()).width).toBe(64);
  });

  it("removes XMP that spells the fields Gps, as drones do", async () => {
    const drone = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:drone-dji="http://www.dji.com/drone-dji/1.0/" drone-dji:GpsLatitude="37.775"/></rdf:RDF></x:xmpmeta>`;
    const original = await sharp({
      create: { width: 16, height: 16, channels: 3, background: "#123456" },
    })
      .withXmp(drone)
      .jpeg()
      .toBuffer();
    expect(withoutLocation(original).includes("GpsLatitude")).toBe(false);
  });

  it("drops a compressed XMP packet too large to read, unread", async () => {
    const { crc32, deflateSync } = await import("node:zlib");
    const plain = await sharp({
      create: { width: 8, height: 8, channels: 3, background: "#000" },
    })
      .png()
      .toBuffer();
    const data = Buffer.concat([
      Buffer.from("XML:com.adobe.xmp\0", "latin1"),
      Buffer.from([0]),
      deflateSync(Buffer.alloc(4 * 1024 * 1024, 0x20)),
    ]);
    const chunk = Buffer.alloc(12 + data.length);
    chunk.writeUInt32BE(data.length, 0);
    chunk.write("zTXt", 4, "latin1");
    data.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
    // After the signature and IHDR (8 + 25 bytes).
    const bomb = Buffer.concat([plain.subarray(0, 33), chunk, plain.subarray(33)]);

    const cleaned = withoutLocation(bomb);

    expect(cleaned.includes("zTXt")).toBe(false);
    expect(cleaned.equals(plain)).toBe(true);
  });

  it("returns the same buffer for a picture with no location, and for other files", async () => {
    const plain = await sharp({
      create: { width: 8, height: 8, channels: 3, background: "#000" },
    })
      .jpeg()
      .toBuffer();
    expect(withoutLocation(plain)).toBe(plain);
    const text = Buffer.from("GPS 37/1 46/1 30/1, not a picture");
    expect(withoutLocation(text)).toBe(text);
  });

  it("leaves a truncated picture as it was", () => {
    const truncated = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0x45, 0x78]);
    expect(withoutLocation(truncated)).toBe(truncated);
  });
});
