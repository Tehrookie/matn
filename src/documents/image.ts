import { crc32, inflateSync } from "node:zlib";

/** Verify our normalized, non-interlaced 8-bit PNG payload, including CRCs and scanline size. */
export function documentImageDimensions(bytes: Buffer): { width: number; height: number } {
  const invalid = (): never => { throw new Error("invalid_document_image_payload"); };
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) invalid();
  let offset = 8, width = 0, height = 0, channels = 0, ended = false;
  const compressed: Buffer[] = [];
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) invalid();
    const length = bytes.readUInt32BE(offset);
    if (offset + 12 + length > bytes.length) invalid();
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== bytes.readUInt32BE(offset + 8 + length)) invalid();
    if (offset === 8 && type !== "IHDR") invalid();
    if (type === "IHDR") {
      if (offset !== 8 || length !== 13) invalid();
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[data[9]!] ?? 0;
      if (!width || !height || !channels || data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0
        || height * (width * channels + 1) > 128 * 1024 ** 2) invalid();
    } else if (type === "IDAT") compressed.push(data);
    else if (type === "IEND") {
      if (length !== 0 || offset + 12 !== bytes.length) invalid();
      ended = true;
    } else if (type[0] === type[0]?.toUpperCase()) invalid();
    offset += 12 + length;
  }
  if (!ended || !compressed.length) invalid();
  const expected = height * (width * channels + 1);
  const pixels = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected });
  if (pixels.length !== expected) invalid();
  for (let row = 0; row < height; row++) if (pixels[row * (width * channels + 1)]! > 4) invalid();
  return { width, height };
}
