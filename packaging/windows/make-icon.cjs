#!/usr/bin/env node
/**
 * Generate the AIOmne application/installer icons (no image libraries, no binary
 * checked into git). Writes into `packaging/windows/build-resources/`:
 *
 *   icon.ico  multi-size ICO (16, 24, 32, 48, 64, 128, 256) with 32-bit BMP frames,
 *             consumed directly by electron-builder (app exe) and NSIS (installer icon)
 *   icon.png  256x256 RGBA PNG (reference/preview)
 *
 * The glyph matches the tray icon drawn by `apps/desktop/build.cjs` and the
 * Tauri icon set in `apps/desktop-tauri/src-tauri/icons`: the AIOmne ring —
 * a blue->teal gradient O on a dark rounded tile (see branding/icon.svg).
 *
 * Usage (from anywhere; build-installer.ps1 calls this before electron-builder):
 *   node packaging/windows/make-icon.cjs
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const here = __dirname;
const outDir = path.join(here, 'build-resources');

const SIZES = [16, 24, 32, 48, 64, 128, 256];

/* ------------------------------------------------------------------ drawing */

/**
 * Render the AIOmne glyph at `size` x `size` and return an RGBA buffer
 * (row-major, top-down, 4 bytes per pixel).
 */
function drawIcon(size) {
  const px = Buffer.alloc(size * size * 4, 0); // transparent
  const cx = size / 2;
  const ringR = 0.2422 * size;
  const halfFrac = size <= 20 ? 0.078 : size <= 32 ? 0.068 : 0.0605;
  const ringHalf = halfFrac * size;
  const corner = 0.219 * size;
  const darkA = [0x17, 0x26, 0x4f];
  const darkB = [0x0a, 0x10, 0x20];
  const accA = [0x5b, 0x8c, 0xff];
  const accB = [0x7c, 0xe3, 0xd2];
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const pxx = x + 0.5;
      const pyy = y + 0.5;
      // full-bleed rounded square with 1px antialias
      const qx = Math.abs(pxx - cx) - (cx - corner);
      const qy = Math.abs(pyy - cx) - (cx - corner);
      const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - corner;
      const tileA = clamp01(0.5 - sdf);
      if (tileA <= 0) continue;
      // dark radial background
      const bg = mix(darkA, darkB, clamp01(Math.hypot(pxx / size - 0.35, pyy / size - 0.25)));
      // gradient ring (blue -> teal along the diagonal)
      const band = Math.abs(Math.hypot(pxx - cx, pyy - cx) - ringR);
      const ringA = clamp01(ringHalf + 0.5 - band);
      let r = bg[0];
      let g = bg[1];
      let b = bg[2];
      if (ringA > 0) {
        const t = clamp01(0.71047 * (pxx / size) + 0.67303 * (pyy / size) - 0.20231);
        const col = mix(accA, accB, t);
        r = col[0] + (r - col[0]) * (1 - ringA);
        g = col[1] + (g - col[1]) * (1 - ringA);
        b = col[2] + (b - col[2]) * (1 - ringA);
      }
      const i = (y * size + x) * 4;
      px[i] = Math.round(r);
      px[i + 1] = Math.round(g);
      px[i + 2] = Math.round(b);
      px[i + 3] = Math.round(255 * tileA);
    }
  }
  return px;
}

/* -------------------------------------------------------------- ICO encoder */

/**
 * Encode one RGBA buffer as a 32bpp BMP icon frame:
 * BITMAPINFOHEADER with doubled height, bottom-up BGRA pixels + empty (opaque) AND mask.
 */
function encodeBmpFrame(rgba, size) {
  const headerSize = 40;
  const xorStride = size * 4;
  const andStride = ((size + 31) >> 5) * 4;
  const imageSize = xorStride * size + andStride * size;
  const buf = Buffer.alloc(headerSize + imageSize, 0);

  buf.writeUInt32LE(headerSize, 0); // biSize
  buf.writeInt32LE(size, 4); // biWidth
  buf.writeInt32LE(size * 2, 8); // biHeight (XOR + AND)
  buf.writeUInt16LE(1, 12); // biPlanes
  buf.writeUInt16LE(32, 14); // biBitCount
  buf.writeUInt32LE(0, 16); // biCompression = BI_RGB
  buf.writeUInt32LE(xorStride * size, 20); // biSizeImage (XOR part)
  // biXPelsPerMeter / biYPelsPerMeter / biClrUsed / biClrImportant stay 0.

  // XOR bitmap: bottom-up rows, BGRA order.
  let off = headerSize;
  for (let y = size - 1; y >= 0; y--) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      buf[off] = rgba[i + 2];
      buf[off + 1] = rgba[i + 1];
      buf[off + 2] = rgba[i];
      buf[off + 3] = rgba[i + 3];
      off += 4;
    }
  }
  // AND mask (all zero = every pixel opaque). The alpha channel above does the real work.
  return buf;
}

/** Build a multi-size ICO file from [{size, bmp}] entries. */
function encodeIco(frames) {
  const dir = Buffer.alloc(6 + frames.length * 16);
  dir.writeUInt16LE(0, 0); // reserved
  dir.writeUInt16LE(1, 2); // type 1 = icon
  dir.writeUInt16LE(frames.length, 4);

  let dataOffset = dir.length;
  const parts = [dir];
  frames.forEach((frame, index) => {
    const e = 6 + index * 16;
    dir[e] = frame.size >= 256 ? 0 : frame.size; // width (0 means 256)
    dir[e + 1] = frame.size >= 256 ? 0 : frame.size; // height
    dir[e + 2] = 0; // color count
    dir[e + 3] = 0; // reserved
    dir.writeUInt16LE(1, e + 4); // planes
    dir.writeUInt16LE(32, e + 6); // bit count
    dir.writeUInt32LE(frame.bmp.length, e + 8); // bytes in resource
    dir.writeUInt32LE(dataOffset, e + 12); // image offset
    dataOffset += frame.bmp.length;
    parts.push(frame.bmp);
  });
  return Buffer.concat(parts);
}

/* -------------------------------------------------------------- PNG encoder */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function be32(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0, 0);
  return out;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  return Buffer.concat([be32(data.length), body, be32(crc32(body))]);
}

function encodePng(rgba, size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.concat([be32(size), be32(size), Buffer.from([8, 6, 0, 0, 0])]); // 8-bit RGBA
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

/* -------------------------------------------------------------------- main */

function main() {
  fs.mkdirSync(outDir, { recursive: true });

  const frames = SIZES.map((size) => ({ size, bmp: encodeBmpFrame(drawIcon(size), size) }));
  const ico = encodeIco(frames);
  const png = encodePng(drawIcon(256), 256);

  const icoPath = path.join(outDir, 'icon.ico');
  const pngPath = path.join(outDir, 'icon.png');
  fs.writeFileSync(icoPath, ico);
  fs.writeFileSync(pngPath, png);

  console.log(`[icons] ${path.relative(process.cwd(), icoPath)} (${SIZES.join('/')} px, ${ico.length} bytes)`);
  console.log(`[icons] ${path.relative(process.cwd(), pngPath)} (256x256, ${png.length} bytes)`);
}

main();
