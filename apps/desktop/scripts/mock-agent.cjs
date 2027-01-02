#!/usr/bin/env node
/**
 * Development-only mock of the agent's loopback control API
 * (docs/PROTOCOL.md §6). Useful for exercising the desktop client while the
 * real @aiomne/agent (built by another workstream) is not running.
 *
 * It is NOT part of the desktop app runtime and is never loaded by Electron.
 *
 *   node apps/desktop/scripts/mock-agent.cjs --port 18791 --home F:\tmp\fk-desktop-test
 *
 * Then launch the desktop client with that home so it reads the token file:
 *   $env:USERPROFILE='F:\tmp\fk-desktop-test'; npx electron apps/desktop
 */

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

const port = Number(argValue('port', '8791'));
const home = argValue('home', os.homedir());
const tokenDir = path.join(home, '.aiomne');
const tokenFile = path.join(tokenDir, 'local-token.json');

fs.mkdirSync(tokenDir, { recursive: true });
fs.writeFileSync(tokenFile, JSON.stringify({ port, token: '' }), { encoding: 'utf8', mode: 0o600 });
const token = crypto.randomBytes(16).toString('hex');
fs.writeFileSync(tokenFile, JSON.stringify({ port, token }), { encoding: 'utf8', mode: 0o600 });
console.log(`[mock-agent] token file ${tokenFile} -> port ${port}`);

const machineId = 'mock-' + crypto.randomBytes(4).toString('hex');
const startedAt = Date.now();
let config = {
  hub: 'ws://127.0.0.1:8787',
  room: 'main',
  name: os.hostname(),
  tags: ['desktop', 'mock'],
  mode: 'plan',
};

function sample() {
  const t = Date.now() / 1000;
  const cpu = 24 + 16 * Math.sin(t / 4) + 5 * Math.sin(t / 1.3);
  const memTotal = 32 * 1024 ** 3;
  const memUsage = 61 + 7 * Math.sin(t / 9);
  const memUsed = (memTotal * memUsage) / 100;
  return {
    ts: Date.now(),
    cpu: {
      usage: Math.max(1, Math.min(99, cpu)),
      perCore: Array.from({ length: 8 }, (_, i) => Math.max(0, Math.min(100, cpu + 10 * Math.sin(t / (2 + i))))),
    },
    mem: { total: memTotal, used: memUsed, free: memTotal - memUsed, usage: memUsage },
    swap: { total: 8 * 1024 ** 3, used: 0.4 * 1024 ** 3 },
    disks: [{ mount: 'C:', total: 512 * 1024 ** 3, used: 300 * 1024 ** 3, usage: 58.6 }],
    net: { rxBps: 420_000 + 180_000 * Math.sin(t / 3), txBps: 90_000 + 40_000 * Math.cos(t / 5) },
    uptimeSec: 3 * 3600 + 1220 + (Date.now() - startedAt) / 1000,
    load: [0.4, 0.5, 0.6],
    battery: { percent: 88, charging: true },
    tempC: 47,
  };
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve(null);
      }
    });
  });
}

const VALID_MODES = new Set(['plan', 'edit', 'bypass']);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  console.log(`[mock-agent] ${req.method} ${url.pathname}`);
  if (req.headers['x-aiomne-token'] !== token) {
    send(res, 401, { ok: false, error: 'invalid token' });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    send(res, 200, {
      mode: config.mode,
      hub: config.hub,
      room: config.room,
      name: config.name,
      connected: true,
      id: machineId,
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/config') {
    send(res, 200, {
      hub: config.hub,
      room: config.room,
      name: config.name,
      tags: config.tags,
      mode: config.mode,
      token: '••••••••',
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/config') {
    const body = (await readBody(req)) || {};
    if (typeof body.hub === 'string') config.hub = body.hub;
    if (typeof body.room === 'string') config.room = body.room;
    if (typeof body.name === 'string') config.name = body.name;
    if (Array.isArray(body.tags)) config.tags = body.tags.filter((tag) => typeof tag === 'string');
    if (VALID_MODES.has(body.mode)) config.mode = body.mode;
    console.log(`[mock-agent] config updated: ${JSON.stringify(config)}${typeof body.token === 'string' ? ' (new token accepted)' : ''}`);
    send(res, 200, {
      hub: config.hub,
      room: config.room,
      name: config.name,
      tags: config.tags,
      mode: config.mode,
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/mode') {
    const body = (await readBody(req)) || {};
    if (!VALID_MODES.has(body.mode)) {
      send(res, 400, { ok: false, error: 'mode must be plan|edit|bypass' });
      return;
    }
    config.mode = body.mode;
    console.log(`[mock-agent] mode -> ${config.mode}`);
    send(res, 200, { mode: config.mode });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/metrics') {
    send(res, 200, sample());
    return;
  }
  send(res, 404, { ok: false, error: `no route for ${req.method} ${url.pathname}` });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[mock-agent] listening on http://127.0.0.1:${port} (ctrl+c to stop)`);
});

function shutdown() {
  console.log('[mock-agent] shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
