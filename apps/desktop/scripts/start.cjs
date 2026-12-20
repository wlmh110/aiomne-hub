#!/usr/bin/env node
/**
 * Cross-platform dev launcher: `npm start -w @aiomne/desktop`.
 *
 * Uses the Electron binary that the workspace `electron` package installed and
 * strips `ELECTRON_RUN_AS_NODE` from the child environment: some CI/agent hosts
 * (including this workspace host) export that variable globally, which would
 * otherwise make `electron .` behave like plain Node and exit without a window.
 */

'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

const appDir = path.resolve(__dirname, '..');

let electronPath;
try {
  // `require('electron')` outside the Electron runtime resolves to the binary path.
  electronPath = require('electron');
} catch (err) {
  console.error('[start] Electron is not installed correctly. Run `npm install` at the repo root.');
  console.error(`[start] ${err.message}`);
  process.exit(1);
}
if (typeof electronPath !== 'string') {
  console.error('[start] Could not resolve the Electron binary path.');
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronPath, [appDir, ...process.argv.slice(2)], { stdio: 'inherit', env, windowsHide: false });
child.on('error', (err) => {
  console.error(`[start] Failed to launch Electron: ${err.message}`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 0));
