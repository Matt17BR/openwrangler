import { crc32 } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function pngChunkTypes(png, label = "Media") {
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`${label} must be a PNG file.`);
  }
  const types = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    types.push(type);
    offset += length + 12;
    if (type === "IEND") break;
  }
  if (types.at(-1) !== "IEND" || offset !== png.length) {
    throw new Error(`${label} contains a malformed PNG chunk sequence.`);
  }
  return types;
}

export function addSrgbChunk(png, label = "Media") {
  const chunks = pngChunkTypes(png, label);
  if (chunks.includes("sRGB")) return png;
  if (chunks[0] !== "IHDR") throw new Error(`${label} must start with a PNG IHDR chunk.`);
  const ihdrLength = png.readUInt32BE(8);
  const insertOffset = 8 + 12 + ihdrLength;
  const type = Buffer.from("sRGB", "ascii");
  const data = Buffer.from([0]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])) >>> 0);
  const chunk = Buffer.concat([length, type, data, crc]);
  return Buffer.concat([png.subarray(0, insertOffset), chunk, png.subarray(insertOffset)]);
}
