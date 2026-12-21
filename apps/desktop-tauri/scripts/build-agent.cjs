#!/usr/bin/env node
/**
 * Stage the AIOmne agent payload for the Tauri desktop bundle.
 *
 *   node apps/desktop-tauri/scripts/build-agent.cjs
 *
 * Runs from apps/desktop-tauri (tauri.conf.json `build.beforeBuildCommand`), but
 * every path is resolved from __dirname so the working directory does not matter.
 *
 * Output layout (bundled as the Tauri resource `agent/`, i.e. <install>\agent\):
 *
 *   agent-dist/agent/
 *     agent.cjs                    esbuild single-file CommonJS bundle of packages/agent
 *     codex-approvals/             opt-in Windows Codex launcher and bridge.cjs
 *     agent-config.json            hub / room / token / mode / name / e2e / tags (defaults)
 *     install-agent.ps1            registers the per-user scheduled task "AIOmne-Agent"
 *     uninstall-agent.ps1          removes the task + stops the agent
 *     agent-lifecycle.ps1          stops previous agents and checks local API readiness
 *     start-agent.ps1              the task action; runs agent.cjs and logs to %LOCALAPPDATA%
 *     node.exe                     portable Node.js runtime (v22.18.0, win-x64): the Tauri
 *                                  binary embeds no Node.js, so the payload carries its own
 *                                  runtime and the target machine needs no Node install
 *     README.txt                   end-user instructions
 *     node_modules/
 *       systeminformation/         external: metrics + process/service enumeration
 *       @homebridge/node-pty-prebuilt-multiarch/
 *                                  external: native ConPTY addon (win32-x64 prebuilds only)
 *
 * Why the two node_modules trees: they are `--external` in the esbuild bundle.
 * node-pty ships a native .node addon (cannot be bundled) and systeminformation
 * is a large runtime-only package; keeping both as real packages next to the
 * bundle lets Node resolve them from <install>\agent\ (both are pure run-time
 * payload; nothing is installed by npm on the target machine).
 *
 * The bundle is CJS: pty.ts loads node-pty through createRequire(import.meta.url),
 * and esbuild replaces import.meta with `{}` in CJS output, so this script defines
 * `import.meta.url` as `__filename` (CJS has it) to keep that require working.
 * Without it the agent silently degrades to the piped-shell backend.
 *
 * The portable node.exe is downloaded once from nodejs.org (SHA-256 verified against
 * the release SHASUMS256.txt) and cached; see NODE_PORTABLE_* below. Set
 * AIOMNE_NODE_EXE=<path> to stage an already downloaded node.exe (offline builds).
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const scriptDir = __dirname;
const appDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(appDir, '..', '..');
const { stageDefaults, verifyDefaults } = require('../../../packaging/windows/agent-defaults.cjs');
const agentSrcDir = path.join(repoRoot, 'packaging', 'windows', 'agent');
const distDir = path.join(appDir, 'agent-dist');
const payloadDir = path.join(distDir, 'agent');
const nodeModulesDir = path.join(payloadDir, 'node_modules');

/** Portable Node.js runtime bundled next to the agent (no Node.js on the target machine). */
const NODE_VERSION = 'v22.18.0';
const NODE_DIST_NAME = `node-${NODE_VERSION}-win-x64`;
const NODE_ZIP_NAME = `${NODE_DIST_NAME}.zip`;
const NODE_DIST_URL = `https://nodejs.org/dist/${NODE_VERSION}/${NODE_ZIP_NAME}`;
const NODE_SHASUMS_URL = `https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt`;

const AGENT_ENTRY = path.join(repoRoot, 'packages', 'agent', 'src', 'index.ts');
const ESBUILD_DIR = path.join(repoRoot, 'node_modules', 'esbuild');

/** Agent installer/registration files reused from the Electron installer. */
const AGENT_FILES = [
  'install-agent.ps1',
  'start-agent.ps1',
  'agent-lifecycle.ps1',
  'uninstall-agent.ps1',
  'README.txt',
];

/** Runtime packages kept out of the esbuild bundle (copied as real packages). */
const EXTERNAL_MODULES = [
  {
    name: 'systeminformation',
    from: path.join(repoRoot, 'node_modules', 'systeminformation'),
    // Whole package: small, pure JS, no runtime dependencies.
    copy: null,
  },
  {
    name: '@homebridge/node-pty-prebuilt-multiarch',
    from: path.join(repoRoot, 'node_modules', '@homebridge', 'node-pty-prebuilt-multiarch'),
    // Only what the CommonJS loader needs: package.json, lib/ and the host prebuild.
    copy: ['package.json', 'lib', path.join('prebuilds', `${process.platform}-${process.arch}`)],
  },
];

function log(message) {
  console.log(`[build-agent] ${message}`);
}

function fail(message) {
  console.error(`[build-agent] ERROR: ${message}`);
  process.exit(1);
}

function sizeKiB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function directorySize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    total += entry.isDirectory() ? directorySize(entryPath) : fs.statSync(entryPath).size;
  }
  return total;
}

/* ------------------------------------------------- portable Node.js runtime */

/**
 * Resolve the cache directory used for the node.exe download.
 *
 * Precedence:
 *   1. AIOMNE_NODE_PORTABLE_CACHE (CI / custom cache)
 *   2. %LOCALAPPDATA%\aiomne\node-portable (per-user cache)
 */
function resolveNodeCacheDir() {
  if (process.env.AIOMNE_NODE_PORTABLE_CACHE) {
    return path.resolve(process.env.AIOMNE_NODE_PORTABLE_CACHE);
  }
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'aiomne', 'node-portable');
}

/** Run the staged node.exe with --version and return the version string ('' on failure). */
function readNodeVersion(nodeExe) {
  const result = spawnSync(nodeExe, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0 || result.error) return '';
  return (result.stdout || '').trim();
}

/** Extract node.exe from a node-vX.Y.Z-win-x64.zip using the Windows bsdtar. */
function extractNodeExe(zipPath, destExe) {
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (!fs.existsSync(tar)) {
    fail(`cannot extract ${path.basename(zipPath)}: ${tar} not found (Windows 10 1803+ is required)`);
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiomne-node-'));
  try {
    const member = `${NODE_DIST_NAME}/node.exe`;
    const result = spawnSync(tar, ['-xf', zipPath, '-C', workDir, member], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.status !== 0) {
      fail(`tar.exe failed to extract ${member} from ${zipPath}: ${(result.stderr || '').trim()}`);
    }
    const extracted = path.join(workDir, NODE_DIST_NAME, 'node.exe');
    if (!fs.existsSync(extracted)) fail(`archive ${zipPath} did not contain ${member}`);
    fs.mkdirSync(path.dirname(destExe), { recursive: true });
    fs.copyFileSync(extracted, destExe);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/** Download the official Node.js release zip, verifying its SHA-256 against SHASUMS256.txt. */
async function downloadNodeZip(zipPath) {
  log(`downloading ${NODE_DIST_URL}`);
  log(`  -> ${zipPath}`);
  const sumsResponse = await fetch(NODE_SHASUMS_URL);
  if (!sumsResponse.ok) {
    fail(`could not fetch ${NODE_SHASUMS_URL} (HTTP ${sumsResponse.status}); set AIOMNE_NODE_EXE to an extracted node.exe for offline builds`);
  }
  const sums = await sumsResponse.text();
  const expected = sums
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .find((parts) => parts.length === 2 && parts[1] === NODE_ZIP_NAME);
  if (!expected) fail(`${NODE_ZIP_NAME} is not listed in ${NODE_SHASUMS_URL}`);

  const response = await fetch(NODE_DIST_URL);
  if (!response.ok) fail(`download failed: ${NODE_DIST_URL} (HTTP ${response.status})`);
  const buffer = Buffer.from(await response.arrayBuffer());
  const actual = crypto.createHash('sha256').update(buffer).digest('hex');
  if (actual !== expected[0]) {
    fail(`SHA-256 mismatch for ${NODE_ZIP_NAME}: expected ${expected[0]}, got ${actual}`);
  }
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.writeFileSync(zipPath, buffer);
  log(`downloaded ${sizeKiB(buffer.length)} (sha256 ${actual})`);
}

/**
 * Return the path of a verified portable node.exe, downloading/extracting it on first use.
 *
 * AIOMNE_NODE_EXE stages an already available node.exe (offline build). Otherwise the
 * cached copy under the cache dir is used and the release zip is downloaded when missing.
 */
async function ensurePortableNode() {
  const override = process.env.AIOMNE_NODE_EXE;
  if (override) {
    const exe = path.resolve(override);
    if (!fs.existsSync(exe)) fail(`AIOMNE_NODE_EXE does not exist: ${exe}`);
    const version = readNodeVersion(exe);
    if (version !== NODE_VERSION) {
      fail(`AIOMNE_NODE_EXE reported '${version || 'no version'}', expected ${NODE_VERSION}`);
    }
    log(`using node.exe from AIOMNE_NODE_EXE: ${exe}`);
    return exe;
  }

  const cacheDir = resolveNodeCacheDir();
  const cachedExe = path.join(cacheDir, NODE_DIST_NAME, 'node.exe');
  if (!fs.existsSync(cachedExe)) {
    const zipPath = path.join(cacheDir, NODE_ZIP_NAME);
    if (!fs.existsSync(zipPath)) {
      await downloadNodeZip(zipPath);
    } else {
      log(`using cached ${zipPath}`);
    }
    log(`extracting node.exe from ${zipPath}`);
    extractNodeExe(zipPath, cachedExe);
  }
  const version = readNodeVersion(cachedExe);
  if (version !== NODE_VERSION) {
    fail(`cached node.exe at ${cachedExe} reported '${version || 'no version'}', expected ${NODE_VERSION} (delete it and rebuild)`);
  }
  log(`portable node: ${version} (${cachedExe})`);
  return cachedExe;
}

/* --------------------------------------------------------------- preflight */

if (Number(process.versions.node.split('.')[0]) < 20) {
  fail(`Node.js 20+ is required to build the agent bundle (found ${process.versions.node}).`);
}
if (!fs.existsSync(AGENT_ENTRY)) fail(`agent entry not found: ${AGENT_ENTRY}`);
if (!fs.existsSync(ESBUILD_DIR)) {
  fail(`esbuild is not installed at ${ESBUILD_DIR} - run "npm install" at the repository root once.`);
}
for (const name of AGENT_FILES) {
  if (!fs.existsSync(path.join(agentSrcDir, name))) fail(`agent resource missing: ${path.join(agentSrcDir, name)}`);
}
for (const mod of EXTERNAL_MODULES) {
  if (!fs.existsSync(mod.from)) fail(`external module not installed: ${mod.from}`);
}

/* ------------------------------------------------------------------ stage */

async function main() {
  log(`staging into ${payloadDir}`);
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(payloadDir, { recursive: true });
  stageDefaults(payloadDir);

  for (const name of AGENT_FILES) {
    fs.copyFileSync(path.join(agentSrcDir, name), path.join(payloadDir, name));
  }

  // Portable Node.js runtime: the Tauri binary embeds no Node.js, so the payload must
  // carry its own runtime or the scheduled task cannot start the agent on a Node-free
  // target machine.
  const portableNode = await ensurePortableNode();
  const stagedNode = path.join(payloadDir, 'node.exe');
  fs.copyFileSync(portableNode, stagedNode);
  const stagedNodeVersion = readNodeVersion(stagedNode);
  if (stagedNodeVersion !== NODE_VERSION) {
    fail(`staged node.exe reported '${stagedNodeVersion || 'no version'}', expected ${NODE_VERSION}`);
  }
  log(`staged node.exe ${stagedNodeVersion} (${sizeKiB(fs.statSync(stagedNode).size)})`);

  for (const mod of EXTERNAL_MODULES) {
    const targetDir = path.join(nodeModulesDir, mod.name);
    fs.mkdirSync(targetDir, { recursive: true });
    const entries = mod.copy ?? fs.readdirSync(mod.from);
    for (const entry of entries) {
      const from = path.join(mod.from, entry);
      if (!fs.existsSync(from)) {
        fail(`external module ${mod.name} is missing ${entry} (expected at ${from})`);
      }
      fs.cpSync(from, path.join(targetDir, entry), { recursive: true });
    }
    log(`copied ${mod.name} (${sizeKiB(directorySize(targetDir))})`);
  }

  /* ----------------------------------------------------- esbuild the agent */

  const esbuild = require(ESBUILD_DIR);
  const bundlePath = path.join(payloadDir, 'agent.cjs');

  log(`esbuild ${esbuild.version}: ${path.relative(repoRoot, AGENT_ENTRY)} -> ${path.relative(repoRoot, bundlePath)}`);
  const result = esbuild.buildSync({
    entryPoints: [AGENT_ENTRY],
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'warning',
    // Native addon + big runtime-only package stay real node_modules entries.
    external: EXTERNAL_MODULES.map((mod) => mod.name),
    // pty.ts uses createRequire(import.meta.url); in CJS output esbuild would
    // otherwise emit createRequire(undefined). __filename is the bundle path, so
    // Node resolves node_modules/@homebridge/... from the payload directory.
    define: { 'import.meta.url': '__filename' },
  });
  if (result.errors && result.errors.length > 0) {
    fail(`esbuild reported ${result.errors.length} error(s)`);
  }
  if (!fs.existsSync(bundlePath)) fail(`esbuild did not produce ${bundlePath}`);
  require(path.join(repoRoot, 'packaging/windows/build-codex-approvals.cjs')).buildCodexApprovals(payloadDir);

  const bundleText = fs.readFileSync(bundlePath, 'utf8');
  if (!/createRequire\W*\(__filename\)/.test(bundleText)) {
    fail('bundled agent.cjs does not call createRequire(__filename): the import.meta.url define did not apply (native PTY would silently fall back to pipes).');
  }
  if (!bundleText.includes('@homebridge/node-pty-prebuilt-multiarch')) {
    fail('bundled agent.cjs does not reference the external node-pty module id.');
  }

  /* -------------------------------------------------------------- verify */

  const required = [
    'agent.cjs',
    path.join('codex-approvals', 'AIOmne.Codex.exe'),
    path.join('codex-approvals', 'bridge.cjs'),
    'agent-config.json',
    'install-agent.ps1',
    'uninstall-agent.ps1',
    'start-agent.ps1',
    'agent-lifecycle.ps1',
    'node.exe',
    'README.txt',
    path.join('node_modules', 'systeminformation', 'lib', 'index.js'),
    path.join('node_modules', 'systeminformation', 'package.json'),
    path.join('node_modules', '@homebridge', 'node-pty-prebuilt-multiarch', 'package.json'),
    path.join('node_modules', '@homebridge', 'node-pty-prebuilt-multiarch', 'lib', 'index.js'),
    path.join('node_modules', '@homebridge', 'node-pty-prebuilt-multiarch', 'prebuilds', `${process.platform}-${process.arch}`, 'conpty.node'),
  ];
  for (const relative of required) {
    if (!fs.existsSync(path.join(payloadDir, relative))) fail(`staged payload is missing ${relative}`);
  }

  verifyDefaults(payloadDir);

  const totalBytes = directorySize(distDir);
  log(`agent.cjs ${sizeKiB(fs.statSync(bundlePath).size)} (external: ${EXTERNAL_MODULES.map((m) => m.name).join(', ')})`);
  log(`node.exe ${sizeKiB(fs.statSync(stagedNode).size)} (portable runtime, target needs no Node.js)`);
  log(`payload ${sizeKiB(totalBytes)} total, ${required.length} required files verified`);
  log('staged agent payload OK');
}

main().catch((error) => {
  fail(error && error.message ? error.message : String(error));
});
