'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 256;

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function inRoundedRect(x, y, left, top, right, bottom, radius) {
  if (x < left || y < top || x > right || y > bottom) return false;
  let cx = x;
  let cy = y;
  if (x < left + radius) cx = left + radius;
  else if (x > right - radius) cx = right - radius;
  if (y < top + radius) cy = top + radius;
  else if (y > bottom - radius) cy = bottom - radius;
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
const margin = 16;
const radius = 48;
for (let y = 0; y < SIZE; y += 1) {
  const row = y * (SIZE * 4 + 1);
  raw[row] = 0;
  for (let x = 0; x < SIZE; x += 1) {
    const offset = row + 1 + x * 4;
    let red = 0;
    let green = 0;
    let blue = 0;
    let alpha = 0;
    if (inRoundedRect(x, y, margin, margin, SIZE - margin - 1, SIZE - margin - 1, radius)) {
      red = 15;
      green = 118;
      blue = 110;
      alpha = 255;
      const dx = x - (SIZE / 2 - 0.5);
      const dy = y - (SIZE / 2 - 0.5);
      const diamond = Math.abs(dx) + Math.abs(dy);
      if (diamond <= 78) {
        red = 246;
        green = 241;
        blue = 231;
      }
      if (diamond <= 28) {
        red = 15;
        green = 118;
        blue = 110;
      }
    }
    raw[offset] = red;
    raw[offset + 1] = green;
    raw[offset + 2] = blue;
    raw[offset + 3] = alpha;
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw)),
  chunk('IEND', Buffer.alloc(0)),
]);

const outDir = path.join(__dirname, '..', 'build');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'icon.png');
fs.writeFileSync(outPath, png);
if (png.readUInt32BE(16) !== SIZE || png.readUInt32BE(20) !== SIZE) {
  throw new Error(`图标尺寸异常：${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`);
}
console.log(`${outPath} ${SIZE}x${SIZE} ${png.length} bytes`);
