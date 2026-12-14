'use strict';
// The same terminal glyph is used in the title bar, tray and shortcuts.
const zlib = require('node:zlib');

function u32(value) {
  const data = Buffer.alloc(4);
  data.writeUInt32BE(value);
  return data;
}

function chunk(name, data) {
  const bytes = Buffer.concat([Buffer.from(name), data]);
  return Buffer.concat([u32(data.length), bytes, u32(zlib.crc32(bytes))]);
}

function png(size) {
  const stride = 4 * size + 1, pixels = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let count = 0, black = 0;
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
      const a = (x + (i + 0.5) / 4) * 32 / size, b = (y + (j + 0.5) / 4) * 32 / size;
      if (a < 1 || a > 31 || b < 2 || b > 26 && (a < 5 || a + b > 37)) continue;
      count++;
      if ((Math.abs(a + Math.abs(b - 14) - 15) <= 2.6 && Math.abs(b - 14) <= 7 && a >= 6) ||
          (a >= 16 && a <= 25 && b >= 17 && b < 20.5)) black++;
    }
    if (!count) continue;
    const off = y * stride + 1 + x * 4;
    for (const [k, value] of [155, 211, 90].entries()) pixels[off + k] = value - (value - 13) * black / count;
    pixels[off + 3] = Math.round(255 * count / 16);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([u32(size), u32(size), Buffer.from([8,6,0,0,0])])),
    chunk('IDAT', zlib.deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

function icon() {
  const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header[2] = 1;
  header[4] = sizes.length;
  let offset = header.length;
  const images = sizes.map((size, i) => {
    const image = png(size), pos = 6 + i * 16;
    header[pos] = header[pos + 1] = size % 256;
    header[pos + 4] = 1;
    header[pos + 6] = 32;
    header.writeUInt32LE(image.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += image.length;
    return image;
  });
  return Buffer.concat([header, ...images]);
}
module.exports = { icon, png };
