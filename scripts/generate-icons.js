'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// Precompute CRC32 table for PNG chunks
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function insideRoundedRect(x, y, rx, ry, rw, rh, radius) {
  if (x < rx || x >= rx + rw || y < ry || y >= ry + rh) return false;
  const dx = Math.max(rx + radius - x, 0, x - (rx + rw - radius - 1));
  const dy = Math.max(ry + radius - y, 0, y - (ry + rh - radius - 1));
  return dx * dx + dy * dy <= radius * radius;
}

function createIconPng(size) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // IHDR chunk: width, height, bit depth 8, color type 6 (RGBA), compression 0, filter 0, interlace 0
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Raw scanlines: 1 filter byte (0) + size * 4 RGBA bytes per row
  const stride = 1 + size * 4;
  const raw = Buffer.alloc(stride * size);

  const s = size;
  const bgR = 9, bgG = 9, bgB = 11; // #09090b

  // Outer card / clipboard body
  const bodyX = Math.round(s * 0.22);
  const bodyY = Math.round(s * 0.20);
  const bodyW = Math.round(s * 0.56);
  const bodyH = Math.round(s * 0.64);
  const bodyR = Math.round(s * 0.09);

  const innerPad = Math.round(s * 0.045);
  const clipW = Math.round(s * 0.24);
  const clipH = Math.round(s * 0.09);
  const clipX = Math.round((s - clipW) / 2);
  const clipY = Math.round(s * 0.14);
  const clipR = Math.round(s * 0.035);

  // Two crisp horizontal lines inside clipboard
  const line1X = Math.round(s * 0.34);
  const line1Y = Math.round(s * 0.43);
  const line1W = Math.round(s * 0.32);
  const lineH = Math.max(2, Math.round(s * 0.045));

  const line2X = Math.round(s * 0.34);
  const line2Y = Math.round(s * 0.55);
  const line2W = Math.round(s * 0.22);

  // Emerald dot / badge in bottom-right of clipboard
  const dotCx = Math.round(s * 0.63);
  const dotCy = Math.round(s * 0.69);
  const dotR = Math.round(s * 0.065);

  for (let y = 0; y < size; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter type None

    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      let r = bgR;
      let g = bgG;
      let b = bgB;
      const a = 255;

      // Subtle zinc-800 rounded square frame
      if (insideRoundedRect(x, y, Math.round(s * 0.06), Math.round(s * 0.06), Math.round(s * 0.88), Math.round(s * 0.88), Math.round(s * 0.18))) {
        r = 18;
        g = 18;
        b = 22;
      }

      // Clipboard body (gradient from blue #3b82f6 to emerald #10b981)
      if (insideRoundedRect(x, y, bodyX, bodyY, bodyW, bodyH, bodyR)) {
        const t = Math.min(1, Math.max(0, (x - bodyX + y - bodyY) / (bodyW + bodyH)));
        r = Math.round(59 * (1 - t) + 16 * t);
        g = Math.round(130 * (1 - t) + 185 * t);
        b = Math.round(246 * (1 - t) + 129 * t);

        // Inner dark surface
        if (insideRoundedRect(x, y, bodyX + innerPad, bodyY + innerPad, bodyW - innerPad * 2, bodyH - innerPad * 2, Math.max(2, bodyR - innerPad))) {
          r = 24;
          g = 24;
          b = 27; // #18181b
        }
      }

      // Top clip clasp
      if (insideRoundedRect(x, y, clipX, clipY, clipW, clipH, clipR)) {
        r = 59;
        g = 130;
        b = 246; // #3b82f6
      }

      // Content lines
      if (
        insideRoundedRect(x, y, line1X, line1Y, line1W, lineH, Math.floor(lineH / 2)) ||
        insideRoundedRect(x, y, line2X, line2Y, line2W, lineH, Math.floor(lineH / 2))
      ) {
        r = 244;
        g = 244;
        b = 245; // #f4f4f5
      }

      // Emerald status dot
      const dx = x - dotCx;
      const dy = y - dotCy;
      if (dx * dx + dy * dy <= dotR * dotR) {
        r = 16;
        g = 185;
        b = 129; // #10b981
      }

      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = a;
    }
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function main() {
  const iconsDir = path.join(__dirname, '..', 'public', 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });

  for (const size of [192, 512]) {
    const outPath = path.join(iconsDir, `icon-${size}.png`);
    const png = createIconPng(size);
    fs.writeFileSync(outPath, png);
    console.log(`Generated ${outPath} (${png.length} bytes)`);
  }
}

main();
