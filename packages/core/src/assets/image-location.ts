// Takes the GPS position out of a picture's metadata without decoding it, so
// the pixels, the capture time, the orientation and the camera stay as they
// were. Covers JPEG, PNG and WebP; any other file passes through unchanged.
import { crc32, inflateSync } from "node:zlib";
import { createLogger } from "../logger.js";

const log = createLogger("image-location");

const GPS_IFD_TAG = 0x8825;
/** Bytes per value of each TIFF field type (TIFF 6.0, section 2). */
const TYPE_SIZES: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
};
const EXIF_HEADER = Buffer.from("Exif\0\0", "latin1");
const XMP_HEADERS = ["http://ns.adobe.com/xap/1.0/\0", "http://ns.adobe.com/xmp/extension/\0"].map(
  (header) => Buffer.from(header, "latin1"),
);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * `bytes` with every GPS field of its EXIF zeroed and emptied, and any XMP
 * packet that names a GPS field removed or blanked. Never throws: a file it
 * cannot read comes back unchanged. Returns `bytes` itself when nothing
 * changed, else a copy.
 */
export function withoutLocation(bytes: Buffer): Buffer {
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegWithoutLocation(bytes);
    if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return pngWithoutLocation(bytes);
    if (
      bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
      bytes.subarray(8, 12).toString("latin1") === "WEBP"
    ) {
      return webpWithoutLocation(bytes);
    }
  } catch (error) {
    log.warn("could not read a picture's metadata", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return bytes;
}

// Case-blind: some cameras spell the fields `Gps…`, as DJI's `drone-dji:GpsLatitude`.
function namesGps(xmp: Buffer): boolean {
  return /gps/i.test(xmp.toString("latin1"));
}

function jpegWithoutLocation(bytes: Buffer): Buffer {
  const out = Buffer.from(bytes);
  const dropped: Array<[number, number]> = [];
  let changed = false;
  let at = 2;
  while (at + 4 <= out.length && out[at] === 0xff) {
    const marker = out[at + 1];
    // Fill bytes, and markers that carry no length.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // Start of scan: compressed data follows, with no more metadata segments.
    if (marker === 0xda || marker === 0xd9) break;
    const length = out.readUInt16BE(at + 2);
    const end = at + 2 + length;
    if (length < 2 || end > out.length) break;
    if (marker === 0xe1) {
      const data = out.subarray(at + 4, end);
      if (data.subarray(0, EXIF_HEADER.length).equals(EXIF_HEADER)) {
        changed = clearGps(data.subarray(EXIF_HEADER.length)) || changed;
      } else if (XMP_HEADERS.some((header) => data.subarray(0, header.length).equals(header))) {
        if (namesGps(data)) dropped.push([at, end]);
      }
    }
    at = end;
  }
  if (dropped.length === 0) return changed ? out : bytes;
  const parts: Buffer[] = [];
  let from = 0;
  for (const [start, end] of dropped) {
    parts.push(out.subarray(from, start));
    from = end;
  }
  parts.push(out.subarray(from));
  return Buffer.concat(parts);
}

function pngWithoutLocation(bytes: Buffer): Buffer {
  const out = Buffer.from(bytes);
  const kept: Buffer[] = [out.subarray(0, 8)];
  let changed = false;
  let at = 8;
  while (at + 12 <= out.length) {
    const length = out.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > out.length) break;
    const type = out.subarray(at + 4, at + 8).toString("latin1");
    const data = out.subarray(at + 8, at + 8 + length);
    if (type === "eXIf" && clearGps(data)) {
      out.writeUInt32BE(crc32(out.subarray(at + 4, at + 8 + length)), at + 8 + length);
      changed = true;
    }
    const xmp = pngXmp(type, data);
    if (xmp && namesGps(xmp)) {
      changed = true;
    } else {
      kept.push(out.subarray(at, end));
    }
    at = end;
    if (type === "IEND") break;
  }
  if (at < out.length) kept.push(out.subarray(at));
  return changed ? Buffer.concat(kept) : bytes;
}

const PNG_XMP_KEYWORD = Buffer.from("XML:com.adobe.xmp\0", "latin1");
/** The most a compressed XMP packet is inflated to; a larger one is dropped unread. */
const MAX_XMP_BYTES = 1024 * 1024;

function inflateXmp(data: Buffer): Buffer {
  try {
    return inflateSync(data, { maxOutputLength: MAX_XMP_BYTES });
  } catch {
    // Too large, or not zlib: read as naming GPS, so the chunk goes.
    return Buffer.from("GPS", "latin1");
  }
}

/** The XMP packet a PNG text chunk carries, inflated; null for any other chunk. */
function pngXmp(type: string, data: Buffer): Buffer | null {
  if (!["tEXt", "zTXt", "iTXt"].includes(type)) return null;
  if (!data.subarray(0, PNG_XMP_KEYWORD.length).equals(PNG_XMP_KEYWORD)) return null;
  const rest = data.subarray(PNG_XMP_KEYWORD.length);
  if (type === "tEXt") return rest;
  // zTXt: a method byte, then zlib data.
  if (type === "zTXt") return inflateXmp(rest.subarray(1));
  // iTXt: a compression flag and method, then a language and a translated
  // keyword, each ended by a zero byte, then the text.
  const compressed = rest[0] === 1;
  const language = rest.indexOf(0, 2);
  const translated = language < 0 ? -1 : rest.indexOf(0, language + 1);
  if (translated < 0) return null;
  const text = rest.subarray(translated + 1);
  return compressed ? inflateXmp(text) : text;
}

function webpWithoutLocation(bytes: Buffer): Buffer {
  const out = Buffer.from(bytes);
  let changed = false;
  let at = 12;
  while (at + 8 <= out.length) {
    const type = out.subarray(at, at + 4).toString("latin1");
    const length = out.readUInt32LE(at + 4);
    const data = out.subarray(at + 8, Math.min(out.length, at + 8 + length));
    if (type === "EXIF") {
      const tiff = data.subarray(0, EXIF_HEADER.length).equals(EXIF_HEADER)
        ? data.subarray(EXIF_HEADER.length)
        : data;
      changed = clearGps(tiff) || changed;
    } else if (type === "XMP " && namesGps(data)) {
      // Blanked in place: removing the chunk would mean rewriting the
      // container's size and its feature flags.
      data.fill(0x20);
      changed = true;
    }
    at += 8 + length + (length % 2);
  }
  return changed ? out : bytes;
}

/**
 * Empties the GPS directory of the TIFF structure in `tiff`, in place: every
 * value it points to is zeroed, then its entry count and entries. The pointer
 * to it stays, now to an empty directory, so no other offset moves. Returns
 * whether it held a GPS directory.
 */
function clearGps(tiff: Buffer): boolean {
  if (tiff.length < 8) return false;
  const order = tiff.subarray(0, 2).toString("latin1");
  if (order !== "II" && order !== "MM") return false;
  const little = order === "II";
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const ifd0 = u32(4);
  if (ifd0 + 2 > tiff.length) return false;
  const entries = u16(ifd0);
  let gps = -1;
  for (let i = 0; i < entries; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (entry + 12 > tiff.length) return false;
    if (u16(entry) === GPS_IFD_TAG) gps = u32(entry + 8);
  }
  if (gps < 0 || gps + 2 > tiff.length) return false;
  const fields = u16(gps);
  const directoryEnd = Math.min(tiff.length, gps + 2 + fields * 12 + 4);
  for (let i = 0; i < fields; i++) {
    const entry = gps + 2 + i * 12;
    if (entry + 12 > tiff.length) break;
    const size = (TYPE_SIZES[u16(entry + 2)] ?? 1) * u32(entry + 4);
    // A value of four bytes or fewer sits in the entry itself, zeroed below.
    if (size > 4) {
      const value = u32(entry + 8);
      if (value < tiff.length) tiff.fill(0, value, Math.min(tiff.length, value + size));
    }
  }
  tiff.fill(0, gps, directoryEnd);
  return true;
}
