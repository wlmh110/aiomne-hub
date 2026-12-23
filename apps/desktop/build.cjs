#!/usr/bin/env node
/**
 * AIOmne desktop build script.
 *
 * Deliberately dependency-free (Node built-ins + the workspace TypeScript
 * compiler only):
 *   1. generates the tray icon as a real PNG (zlib + a hand-rolled CRC32,
 *      no image libraries, no binary checked into git),
 *   2. copies the framework-free renderer assets into `dist/renderer/`,
 *   3. compiles `src/*.ts` to `dist/` with the workspace TypeScript compiler,
 *   4. prints the packaging instructions (electron-builder is intentionally NOT
 *      a dependency in this milestone; when it is added, this is the hook).
 *
 * Usage (from anywhere):
 *   node apps/desktop/build.cjs
 *   node apps/desktop/scripts/build.cjs
 *   npm run build -w @aiomne/desktop
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const appDir = path.resolve(__dirname); // apps/desktop
const repoRoot = path.resolve(appDir, '..', '..');
const srcDir = path.join(appDir, 'src');
const distDir = path.join(appDir, 'dist');
const srcRenderer = path.join(srcDir, 'renderer');
const distRenderer = path.join(distDir, 'renderer');
const trayPngPath = path.join(distDir, 'tray.png');

/* ------------------------------------------------------------------ tray PNG */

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

/**
 * Draw the tray glyph: the AIOmne ring (gradient O on a dark rounded tile).
 * RGBA, filter type 0 per scanline, zlib-compressed (level 9).
 */
function makeTrayPng(size, template = false) {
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
      const i = (y * size + x) * 4;
      if (template) {
        // The menu bar icon is a transparent ring. A rounded tile would
        // turn into a solid square when macOS applies its template tint.
        const distance = Math.hypot(pxx - cx, pyy - cx);
        const edge = Math.abs(distance - size * 11 / 32) - size * 3 / 32;
        px[i + 3] = Math.round(255 * clamp01(0.5 - edge));
        continue;
      }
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
      px[i] = Math.round(r);
      px[i + 1] = Math.round(g);
      px[i + 2] = Math.round(b);
      px[i + 3] = Math.round(255 * tileA);
    }
  }
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.concat([be32(size), be32(size), Buffer.from([8, 6, 0, 0, 0])]); // 8-bit RGBA
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function writeTrayIcon() {
  const png = makeTrayPng(16);
  fs.writeFileSync(trayPngPath, png);
  // Keep these adjacent and named exactly so nativeImage loads both scales.
  fs.writeFileSync(path.join(distDir, 'trayTemplate.png'), makeTrayPng(16, true));
  fs.writeFileSync(path.join(distDir, 'trayTemplate@2x.png'), makeTrayPng(32, true));
  console.log(`[build] tray icon      -> ${path.relative(repoRoot, trayPngPath)} (16x16 PNG, ${png.length} bytes)`);
}

/* ---------------------------------------------------------------- file copy */

function copyRenderer() {
  if (!fs.existsSync(srcRenderer)) {
    console.error(`[build] missing renderer source: ${srcRenderer}`);
    process.exit(1);
  }
  fs.rmSync(distRenderer, { recursive: true, force: true });
  fs.cpSync(srcRenderer, distRenderer, { recursive: true });
  const files = fs
    .readdirSync(distRenderer, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(repoRoot, path.join(e.parentPath ?? distRenderer, e.name)));
  console.log(`[build] renderer assets -> dist/renderer/ (${files.length} files: ${files.map((f) => path.basename(f)).join(', ')})`);
}

/* --------------------------------------------------------------- typeScript */

function findTsc() {
  const candidates = [
    path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
    path.join(appDir, 'node_modules', 'typescript', 'bin', 'tsc'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function compileTypeScript() {
  const tsc = findTsc();
  if (!tsc) {
    console.error('[build] TypeScript compiler not found. Run `npm install` at the repository root first.');
    process.exit(1);
  }
  console.log(`[build] tsc            -> ${path.relative(repoRoot, tsc)} -p apps/desktop/tsconfig.json`);
  const result = spawnSync(process.execPath, [tsc, '-p', path.join(appDir, 'tsconfig.json')], {
    cwd: appDir,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[build] tsc failed to start: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[build] tsc failed with exit code ${result.status}`);
    process.exit(result.status ?? 1);
  }
}

/* ------------------------------------------------------------------ package */

function resolveElectronBuilder() {
  for (const base of [repoRoot, appDir]) {
    try {
      const pkg = require.resolve('electron-builder/package.json', { paths: [base] });
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return { version: require(path.join(path.dirname(pkg), 'package.json')).version };
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function verifyDist() {
  const required = ['main.js', 'preload.js', 'agentClient.js', 'shared.js', 'tray.png',
    'trayTemplate.png', 'trayTemplate@2x.png', 'renderer/index.html', 'renderer/update-loader.js', 'renderer/i18n.js', 'renderer/renderer.js', 'renderer/style.css'];
  const missing = required.filter((rel) => !fs.existsSync(path.join(distDir, rel)));
  if (missing.length > 0) {
    console.error(`[build] dist is incomplete, missing: ${missing.join(', ')}`);
    process.exit(1);
  }
  console.log('[build] dist verified   -> main.js, preload.js, shared.js, agentClient.js, tray.png, renderer/{index.html,update-loader.js,i18n.js,renderer.js,style.css}');
}

function printPackagingNotes() {
  const builder = resolveElectronBuilder();
  if (builder) {
    console.log(`[build] electron-builder ${builder.version} detected. Package with:`);
    console.log('        npx electron-builder --win nsis -c.directories.app=apps/desktop');
    return;
  }
  console.log('');
  console.log('[build] packaging: electron-builder is NOT installed (intentionally: no new dependencies in this milestone).');
  console.log('        The app already runs as an unpacked Electron app:');
  console.log('          node apps/desktop/build.cjs');
  console.log('          npx electron apps/desktop          # from the repo root');
  console.log('        When electron-builder is added later, use it as this build hook:');
  console.log('          npx electron-builder --win nsis -c.directories.app=apps/desktop');
  console.log('        Suggested apps/desktop/package.json "build" block (NOT added now):');
  console.log('          {');
  console.log('            "appId": "com.aiomne.desktop",');
  console.log('            "productName": "AIOmne",');
  console.log('            "files": ["dist/**/*", "package.json"],');
  console.log('            "directories": { "app": "apps/desktop", "output": "release" },');
  console.log('            "win": { "target": "nsis" }');
  console.log('          }');
}

/* -------------------------------------------------------------------- main */

function main() {
  console.log('[build] AIOmne desktop');
  fs.mkdirSync(distDir, { recursive: true });
  writeTrayIcon();
  copyRenderer();
  compileTypeScript();
  verifyDist();
  printPackagingNotes();
  console.log('[build] done.');
}

main();
