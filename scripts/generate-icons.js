'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// Precompute CRC32 table for PNG chunk checksums.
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

function createIconPng(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const center = size / 2;
  const cornerRadius = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (size * 4 + 1);
    raw[rowOffset] = 0; // Filter type 0 (None)

    for (let x = 0; x < size; x++) {
      const pxOffset = rowOffset + 1 + x * 4;

      // Rounded rectangle mask
      const dx = Math.max(Math.abs(x - center) - (size * 0.5 - cornerRadius), 0);
      const dy = Math.max(Math.abs(y - center) - (size * 0.5 - cornerRadius), 0);
      const dist = Math.sqrt(dx * dx + dy * dy);

      if (dist > cornerRadius) {
        raw[pxOffset] = 0;
        raw[pxOffset + 1] = 0;
        raw[pxOffset + 2] = 0;
        raw[pxOffset + 3] = 0;
        continue;
      }

      let r = 22;
      let g = 27;
      let b = 34;

      const bx = (x - center) / size;
      const by = (y - center) / size;

      const inBoard = Math.abs(bx) <= 0.24 && by >= -0.24 && by <= 0.28;
      const inInnerBoard = Math.abs(bx) <= 0.19 && by >= -0.18 && by <= 0.23;
      const inClipTop = Math.abs(bx) <= 0.12 && by >= -0.31 && by <= -0.20;
      const inBoltLine1 = Math.abs(bx) <= 0.11 && Math.abs(by - (-0.04)) <= 0.025;
      const inBoltLine2 = Math.abs(bx) <= 0.11 && Math.abs(by - 0.06) <= 0.025;
      const inBoltLine3 = bx >= -0.11 && bx <= 0.04 && Math.abs(by - 0.15) <= 0.025;

      if (inClipTop || inBoltLine1 || inBoltLine2 || inBoltLine3) {
        r = 47;
        g = 129;
        b = 247;
      } else if (inBoard && !inInnerBoard) {
        r = 230;
        g = 237;
        b = 243;
      } else if (inInnerBoard) {
        r = 13;
        g = 17;
        b = 23;
      }

      raw[pxOffset] = r;
      raw[pxOffset + 1] = g;
      raw[pxOffset + 2] = b;
      raw[pxOffset + 3] = 255;
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function generateIcons(outDir = path.join(__dirname, '..', 'public', 'icons')) {
  fs.mkdirSync(outDir, { recursive: true });
  const sizes = [192, 512];
  for (const size of sizes) {
    const filePath = path.join(outDir, `icon-${size}.png`);
    const buf = createIconPng(size);
    fs.writeFileSync(filePath, buf);
  }
  return sizes.map((s) => path.join(outDir, `icon-${s}.png`));
}

if (require.main === module) {
  const generated = generateIcons();
  console.log('Generated icons:', generated.join(', '));
}

module.exports = { generateIcons, createIconPng };
