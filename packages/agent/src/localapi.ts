// Local control API for the desktop client on the same machine.
//
//   GET  /status   → { ok, pid, version, id, name, mode, hub, room, configured, connected, peers, caps }
//   GET  /config   → { ok, config: { id, hub, token: masked, hasToken, room, name, tags, mode } }
//   POST /connection-code → { ok, code } (native desktop only, after Hub hello_ok)
//   POST /config   → { ok, config, reconnecting:true }   (hub, token, room, name, tags, mode)
//   POST /mode     → { ok, mode }
//   POST /updates  → { ok, updates } (native desktop only)
//   POST /devices  → { ok, devices, url?, qr?, expiresAt? } (native desktop only)
//   GET  /metrics  → { ok, metrics: MetricsSample }
//   errors         → { ok:false, error, code? }
// Configuration reads only expose the token mask. Credential export is separate.
//
// Binds 127.0.0.1 only and requires `x-aiomne-token`, the per-machine token in
// ~/.aiomne/local-token.json (created 0600 on first start). The GUI is just a
// client of this API — it never talks to the hub as a privileged process.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { aiomneHome, isHubAddress } from './config.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AgentInfo, AgentMode, Capabilities, MetricsSample } from '@aiomne/protocol';
import { AGENT_MODES, isAgentMode } from './config.js';
import { AgentError, toFleetError } from './errors.js';
import type { UpdateStatus, UpdateRequest } from './updates.js';
import type { DesktopDevices } from './devices.js';

export const LOCAL_API_HOST = '127.0.0.1';
export const LOCAL_API_PORT = 8791;

const MAX_BODY_BYTES = 64 * 1024;

export interface LocalStatus {
  version: string;
  updates?: UpdateStatus;
  id: string;
  name: string;
  mode: AgentMode;
  hub: string;
  room: string;
  configured: boolean;
  connected: boolean;
  peers: AgentInfo[];
  caps: Capabilities;
}

export interface LocalConfig {
  id: string;
  hub: string;
  /** Write-only in responses: always the mask when a token is set. */
  token: string;
  hasToken: boolean;
  room: string;
  name: string;
  tags: string[];
  mode: AgentMode;
  /** Saved end-to-end encryption secret ('' when E2E is disabled). */
  e2e: string;
  hasE2e: boolean;
}

/** Placeholder returned instead of the hub token (docs/PROTOCOL.md §6). */
export const MASKED_TOKEN = '********';

/** True for token values that are placeholders, not a real secret to store. */
export function isMaskedToken(value: string): boolean {
  return value === MASKED_TOKEN || /^\*+$/.test(value);
}

export interface LocalConfigPatch {
  hub?: string;
  token?: string;
  room?: string;
  name?: string;
  tags?: string[];
  mode?: AgentMode;
  /** Set/clear the E2E secret ('' disables E2E). */
  e2e?: string;
}

/** What the local API needs from the agent runtime (implemented in index.ts). */
export interface LocalApiRuntime {
  status(): LocalStatus;
  update?(request: UpdateRequest): UpdateStatus;
  devices?(request: Record<string, unknown>): Promise<DesktopDevices>;
  config(): LocalConfig;
  /** Return null until the current connection is authenticated. */
  connectionCode(): string | null | Promise<string | null>;
  /** Persist to ~/.aiomne/agent.json and reconnect to the (new) hub. */
  applyConfig(patch: LocalConfigPatch): Promise<LocalConfig>;
  setMode(mode: AgentMode): Promise<void>;
  metrics(): Promise<MetricsSample>;
}

export interface LocalApiHandle {
  server: http.Server;
  host: string;
  port: number;
  token: string;
  tokenFile: string;
  close(): Promise<void>;
}

export function localTokenPath(): string {
  return path.join(aiomneHome(), 'local-token.json');
}

/**
 * Read the per-machine token, creating `{port, token}` if missing. The token is
 * kept stable across restarts so the desktop client keeps working; the port is
 * rewritten so an outdated file self-heals.
 */
export function ensureLocalToken(port = LOCAL_API_PORT): { port: number; token: string; file: string } {
  const file = localTokenPath();
  let token = '';
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: unknown };
    if (typeof j.token === 'string' && j.token.length >= 16) token = j.token;
  } catch {
    /* first run or unreadable: mint a fresh token below */
  }
  if (!token) token = randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify({ port, token }, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* Windows: best effort */
    }
  } catch (e) {
    console.error(`[agent] could not write ${file}:`, (e as Error).message);
  }
  return { port, token, file };
}

function tokenMatches(given: string, expected: string): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function headerValue(req: http.IncomingMessage, name: string): string {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw[0] || '' : raw || '';
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new AgentError('BAD_REQUEST', 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new AgentError('BAD_REQUEST', 'body must be a JSON object'));
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new AgentError('BAD_REQUEST', 'invalid JSON body'));
      }
    });
    req.on('error', (e) => reject(e));
  });
}

function optionalString(body: Record<string, unknown>, key: string, max = 2048): string | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new AgentError('BAD_REQUEST', `${key} must be a string`);
  const trimmed = v.trim();
  if (!trimmed) throw new AgentError('BAD_REQUEST', `${key} must not be empty`);
  if (trimmed.length > max) throw new AgentError('BAD_REQUEST', `${key} is too long`);
  return trimmed;
}

function validateMode(v: unknown): AgentMode {
  if (!isAgentMode(v)) {
    throw new AgentError('BAD_REQUEST', `mode must be one of ${AGENT_MODES.join('|')}`);
  }
  return v;
}

function validatePatch(body: Record<string, unknown>): LocalConfigPatch {
  const patch: LocalConfigPatch = {};
  const hub = optionalString(body, 'hub');
  if (hub !== undefined) {
    if (!isHubAddress(hub)) {
      throw new AgentError('BAD_REQUEST', 'hub must be a ws://, wss://, http:// or https:// URL');
    }
    patch.hub = hub;
  }
  const token = optionalString(body, 'token', 4096);
  if (token !== undefined) patch.token = token;
  const room = optionalString(body, 'room', 256);
  if (room !== undefined) patch.room = room;
  const name = optionalString(body, 'name', 256);
  if (name !== undefined) patch.name = name;
  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== 'string')) {
      throw new AgentError('BAD_REQUEST', 'tags must be an array of strings');
    }
    patch.tags = [...new Set((body.tags as string[]).map((t) => t.trim()).filter(Boolean))].slice(0, 32);
  }
  if (body.mode !== undefined) patch.mode = validateMode(body.mode);
  const e2e = body.e2e === '' ? '' : optionalString(body, 'e2e', 512);
  if (e2e !== undefined) {
    const trimmed = e2e.trim();
    if (trimmed && trimmed.length < 8) {
      throw new AgentError('BAD_REQUEST', 'e2e secret must be at least 8 characters (or empty to disable E2E)');
    }
    patch.e2e = trimmed;
  }
  return patch;
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse, runtime: LocalApiRuntime, token: string): Promise<void> {
  res.setHeader('cache-control', 'no-store');
  const url = new URL(req.url || '/', `http://${LOCAL_API_HOST}`);
  const exporting = url.pathname === '/connection-code';
  const updates = url.pathname === '/updates';
  const devices = url.pathname === '/devices';
  // The native desktop also uses this API to read the room key and change
  // machine permissions. It is never a browser endpoint, even on loopback.
  if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined || req.method === 'OPTIONS') {
    sendJson(res, 403, { ok: false, code: 'LOCAL_ONLY', error: 'Native desktop only' });
    return;
  }
  if (!tokenMatches(headerValue(req, 'x-aiomne-token'), token)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized: missing or wrong x-aiomne-token' });
    return;
  }
  if (devices && req.method === 'POST' && runtime.devices) {
    const body = await readJson(req);
    if (body.action === 'enableEncryption') {
      // Bootstrap the first computer only. Never rotate an existing key, or
      // act on a stale dialog after a change of server or room.
      const status = runtime.status();
      if (Object.keys(body).length !== 3 || !status.connected || status.hub !== body.hub ||
          status.room !== body.room || runtime.config().hasE2e) {
        sendJson(res, 409, { ok: false, error: 'Connection or encryption settings changed' });
        return;
      }
      await runtime.applyConfig({ e2e: randomBytes(32).toString('hex') });
      sendJson(res, 200, { ok: true, devices: [] });
      return;
    }
    const result = await runtime.devices(body);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (updates && req.method === 'POST' && runtime.update) {
    const body = await readJson(req);
    if (Object.keys(body).length !== 1 || (typeof body.enabled !== 'boolean' && body.check !== true)) {
      throw new AgentError('BAD_REQUEST', 'Expected {enabled: boolean} or {check: true}');
    }
    const request = typeof body.enabled === 'boolean' ? { enabled: body.enabled } : { check: true as const };
    sendJson(res, 200, { ok: true, updates: runtime.update(request) });
    return;
  }
  if (exporting && req.method === 'POST') {
    if (runtime.status().caps['agent.joined']) {
      sendJson(res, 403, { ok: false, code: 'MODE_DENIED', error: 'Only owner computers can issue invitations' });
      return;
    }
    let code: string | null;
    try {
      code = await runtime.connectionCode();
    } catch {
      sendJson(res, 422, { ok: false, code: 'INVALID_CONNECTION', error: 'Computer invitation unavailable' });
      return;
    }
    if (!code) {
      sendJson(res, 409, { ok: false, code: 'NOT_CONNECTED', error: 'Hub not connected' });
      return;
    }
    sendJson(res, 200, { ok: true, code });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/status') {
    sendJson(res, 200, { ok: true, pid: process.pid, ...runtime.status() });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/config') {
    sendJson(res, 200, { ok: true, config: runtime.config() });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/config') {
    const body = await readJson(req);
    const patch = validatePatch(body);
    if (body.generateE2e === true) {
      patch.e2e = randomBytes(32).toString('hex');
    }
    const config = await runtime.applyConfig(patch);
    sendJson(res, 200, { ok: true, config, reconnecting: config.hasToken });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/mode') {
    const body = await readJson(req);
    const mode = validateMode(body.mode);
    await runtime.setMode(mode);
    sendJson(res, 200, { ok: true, mode });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/metrics') {
    const metrics = await runtime.metrics();
    sendJson(res, 200, { ok: true, metrics });
    return;
  }
  sendJson(res, 404, { ok: false, error: `no such endpoint: ${req.method} ${url.pathname}` });
}

export function startLocalApi(runtime: LocalApiRuntime, opts: { port?: number } = {}): Promise<LocalApiHandle> {
  const port = opts.port ?? LOCAL_API_PORT;
  const server = http.createServer();
  const serve = (token: string): http.RequestListener => (req, res) => {
    handleRequest(req, res, runtime, token).catch((e: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const err = toFleetError(e);
      const status = e instanceof AgentError && e.code === 'BAD_REQUEST' ? 400 :
        e instanceof AgentError && e.code === 'MODE_DENIED' ? 403 :
        e instanceof AgentError && e.code === 'NOT_FOUND' ? 404 : 500;
      sendJson(res, status, { ok: false, code: err.code, error: err.message });
    });
  };

  return new Promise<LocalApiHandle>((resolve, reject) => {
    const onError = (e: NodeJS.ErrnoException): void => {
      reject(new AgentError(e.code === 'EADDRINUSE' ? 'BUSY' : 'INTERNAL', `local API cannot listen on ${LOCAL_API_HOST}:${port}: ${e.message}`));
    };
    server.once('error', onError);
    server.listen(port, LOCAL_API_HOST, () => {
      server.off('error', onError);
      server.on('error', (e) => console.error('[agent] local API error:', (e as Error).message));
      // A failed second instance must never rewrite the active desktop token.
      const tokenInfo = ensureLocalToken(port);
      const token = tokenInfo.token;
      server.on('request', serve(token));
      resolve({
        server,
        host: LOCAL_API_HOST,
        port,
        token,
        tokenFile: tokenInfo.file,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
