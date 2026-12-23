// Inspects an uploaded logo from its actual bytes; the declared type and
// file name are never trusted. Header structure only, no image library.
const zlib = require("node:zlib");

// zlib.crc32 only exists in recent Node versions.
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const MAX_LOGO_BYTES = 150 * 1024;
const MAX_SIDE = 1200;
const MIN_SIDE = 16;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function inspectPng(buffer) {
  let offset = 8;
  let header = null;
  let ended = false;
  const data = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > buffer.length) return null;
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    if (crc32(buffer.subarray(offset + 4, end - 4)) !== buffer.readUInt32BE(end - 4)) return null;
    if (!header) {
      if (type !== "IHDR" || length !== 13) return null;
      header = {
        width: buffer.readUInt32BE(offset + 8), height: buffer.readUInt32BE(offset + 12),
        depth: buffer[offset + 16], color: buffer[offset + 17], interlace: buffer[offset + 20],
      };
    } else if (type === "IDAT") data.push(buffer.subarray(offset + 8, end - 4));
    else if (type === "acTL") return null; // animated
    offset = end;
    if (type === "IEND") { ended = true; break; }
  }
  if (!header || !ended || offset !== buffer.length || !data.length || !PNG_CHANNELS[header.color]) return null;
  if (header.width > MAX_SIDE || header.height > MAX_SIDE) return header; // size reported by the caller
  const row = Math.ceil((header.width * PNG_CHANNELS[header.color] * header.depth) / 8) + 1;
  try {
    // Bounded: a tiny file can't expand into an enormous image.
    const pixels = zlib.inflateSync(Buffer.concat(data), { maxOutputLength: row * header.height * 2 + 1024 });
    if (!header.interlace && pixels.length !== row * header.height) return null;
  } catch { return null; }
  return header;
}

function inspectJpeg(buffer) {
  if (buffer[buffer.length - 2] !== 0xff || buffer[buffer.length - 1] !== 0xd9) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1];
    if (marker === 0xff) { offset += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    if (marker === 0xda) return null;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    offset += 2 + length;
  }
  return null;
}

function inspectWebp(buffer) {
  if (buffer.length < 30 || buffer.readUInt32LE(4) + 8 !== buffer.length) return null;
  const kind = buffer.toString("latin1", 12, 16);
  if (kind === "VP8 ") {
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null;
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  if (kind === "VP8L") {
    if (buffer[20] !== 0x2f) return null;
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === "VP8X") {
    if (buffer[20] & 0x02) return null; // animated
    return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
  }
  return null;
}

/** Returns { contentType, width, height } or { error } (French, user-facing). */
function inspectLogo(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return { error: "Aucune image reçue." };
  if (buffer.length > MAX_LOGO_BYTES) return { error: `Le logo dépasse ${MAX_LOGO_BYTES / 1024} Ko.` };
  let contentType;
  let size;
  if (buffer.subarray(0, 8).equals(PNG_SIGNATURE)) { contentType = "image/png"; size = inspectPng(buffer); }
  else if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) { contentType = "image/jpeg"; size = inspectJpeg(buffer); }
  else if (buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") { contentType = "image/webp"; size = inspectWebp(buffer); }
  else return { error: "Format non pris en charge : utilisez une image PNG, JPEG ou WebP." };
  if (!size) return { error: "Image illisible ou endommagée." };
  if (size.width < MIN_SIDE || size.height < MIN_SIDE) return { error: `Image trop petite (${MIN_SIDE} px au minimum).` };
  if (size.width > MAX_SIDE || size.height > MAX_SIDE) return { error: `Image trop grande (${MAX_SIDE} px au maximum par côté).` };
  return { contentType, width: size.width, height: size.height };
}

module.exports = { MAX_LOGO_BYTES, MAX_SIDE, inspectLogo };
