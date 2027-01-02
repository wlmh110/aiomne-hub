/**
 * Local agent control API client (`docs/PROTOCOL.md` §6).
 *
 * The agent listens on 127.0.0.1 (default port 8791) and authenticates every
 * request with `x-aiomne-token`. The port + token live in
 * `~/.aiomne/local-token.json` (`{ "port": 8791, "token": "…" }`, created 0600
 * on the agent's first start).
 *
 * Endpoints used here (contract implemented by `@aiomne/agent`):
 *   GET  /status   -> { mode, hub, room, name, connected, id }
 *   GET  /config   -> { hub, room, name, tags, mode }  (token masked)
 *   POST /config   -> same fields, persists and reconnects
 *   POST /mode     -> { mode: "plan" | "edit" | "bypass" }
 *   POST /connection-code -> a single-use computer invitation, main process only
 *   GET  /metrics  -> one MetricsSample
 *
 * Everything stays on loopback, in the Electron main process. It is never
 * exposed to the renderer or to the network.
 */

import { promises as fs } from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import type { AgentConfig, AgentMode, AgentStatus, ClientUpdates, ConfigUpdate, DeviceList, MetricsSample, UpdateRequest } from './shared.js';
import { DEFAULT_LOCAL_PORT, isAgentMode } from './shared.js';

/** `~/.aiomne/local-token.json` on the current machine. */
export const LOCAL_TOKEN_FILE = path.join(os.homedir(), '.aiomne', 'local-token.json');

export type LocalAgentErrorKind =
  | 'not_installed'
  | 'not_running'
  | 'unauthorized'
  | 'token_invalid'
  | 'timeout'
  | 'http'
  | 'invalid';

/** Error carrying a stable `kind` for mapping onto UI states. */
export class LocalAgentError extends Error {
  readonly kind: LocalAgentErrorKind;

  constructor(kind: LocalAgentErrorKind, message: string, readonly status?: number) {
    super(message);
    this.name = 'LocalAgentError';
    this.kind = kind;
  }
}

export interface LocalToken {
  port: number;
  token: string;
}

interface RawStatus {
  caps?: unknown;
  version?: unknown;
  updates?: unknown;
  configured?: unknown;
  mode?: unknown;
  hub?: unknown;
  room?: unknown;
  name?: unknown;
  connected?: unknown;
  id?: unknown;
}

interface RawConfig {
  hasToken?: unknown;
  hub?: unknown;
  room?: unknown;
  name?: unknown;
  tags?: unknown;
  mode?: unknown;
  e2e?: unknown;
  hasE2e?: unknown;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

/**
 * The live agent wraps replies in an `{ ok: true, ...payload }` envelope while
 * `docs/PROTOCOL.md` §6 documents bare payloads (`GET /status` -> `{ mode, … }`,
 * `GET /config` -> `{ hub, … }`, `GET /metrics` -> one MetricsSample). Accept
 * both shapes so the client works with either agent build.
 */
function unwrapPayload<T>(raw: unknown, keys: readonly string[]): T {
  const obj = asRecord(raw);
  if (obj) {
    if (obj.ok === false) {
      throw new LocalAgentError('http', typeof obj.error === 'string' && obj.error ? obj.error : 'local agent reported an error');
    }
    for (const key of keys) {
      const value = obj[key];
      if (value !== null && typeof value === 'object') return value as T;
    }
  }
  return raw as T;
}

/** True when an object carries at least one field of the documented config shape. */
function looksLikeConfig(value: unknown): boolean {
  const obj = asRecord(value);
  if (!obj) return false;
  return ['hub', 'room', 'name', 'tags', 'mode', 'e2e', 'hasE2e'].some((key) => key in obj);
}


function normalizeUpdates(value: unknown): ClientUpdates | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.enabled !== 'boolean' || typeof raw.state !== 'string' ||
      !['idle', 'checking', 'current', 'downloading', 'ready', 'failed', 'unsupported'].includes(raw.state)) return;
  return {
    enabled: raw.enabled,
    state: raw.state as ClientUpdates['state'],
    version: asString(raw.version) || undefined,
    checkedAt: typeof raw.checkedAt === 'number' && Number.isFinite(raw.checkedAt) ? raw.checkedAt : undefined,
  };
}

function normalizeStatus(raw: RawStatus): AgentStatus {
  return {
    id: asString(raw.id),
    name: asString(raw.name),
    version: asString(raw.version) || undefined,
    updates: normalizeUpdates(raw.updates),
    hub: asString(raw.hub),
    room: asString(raw.room),
    mode: isAgentMode(raw.mode) ? raw.mode : 'plan',
    editRestricted: asRecord(raw.caps)?.['mode.editRestricted'] === 1,
    encrypted: asRecord(raw.caps)?.e2e === 1,
    canInvite: asRecord(raw.caps)?.['agent.invite'] === 1,
    joined: asRecord(raw.caps)?.['agent.joined'] === 1 || /^joined-[\w-]{22}$/.test(asString(raw.id)),
    connected: raw.connected === true,
    configured: typeof raw.configured === 'boolean' ? raw.configured : undefined,
  };
}

function normalizeConfig(raw: RawConfig): AgentConfig {
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string') : [];
  // Older agent builds predate the E2E fields: code defensively with '' / false
  // so the renderer can still render its E2E row (and say E2E is not exposed).
  const e2e = typeof raw.e2e === 'string' ? raw.e2e : '';
  return {
    hub: asString(raw.hub),
    room: asString(raw.room),
    name: asString(raw.name),
    tags,
    hasToken: typeof raw.hasToken === 'boolean' ? raw.hasToken : undefined,
    mode: isAgentMode(raw.mode) ? raw.mode : 'plan',
    e2e,
    hasE2e: raw.hasE2e === true || e2e.length > 0,
  };
}

/**
 * Read the token file the agent writes on first start.
 *
 * A missing file is the canonical "agent not installed / never started" signal
 * (`docs/PROTOCOL.md` §6). A malformed file is reported separately so the UI
 * can tell the user to delete it rather than reinstall.
 */
export async function readLocalToken(tokenFile: string = LOCAL_TOKEN_FILE): Promise<LocalToken> {
  let rawText: string;
  try {
    rawText = await fs.readFile(tokenFile, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new LocalAgentError(
        'not_installed',
        `Agent not installed / not running: token file ${tokenFile} does not exist. The agent creates it on first start.`,
      );
    }
    throw new LocalAgentError('http', `Cannot read ${tokenFile}: ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new LocalAgentError('token_invalid', `Token file ${tokenFile} is not valid JSON. Delete it and restart the agent.`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new LocalAgentError('token_invalid', `Token file ${tokenFile} has an unexpected shape. Delete it and restart the agent.`);
  }
  const obj = parsed as Record<string, unknown>;
  const token = typeof obj.token === 'string' ? obj.token : '';
  if (!token) {
    throw new LocalAgentError('token_invalid', `Token file ${tokenFile} is missing the "token" field. Delete it and restart the agent.`);
  }
  const portRaw = obj.port;
  const port = typeof portRaw === 'number' && Number.isInteger(portRaw) && portRaw > 0 && portRaw <= 65535 ? portRaw : DEFAULT_LOCAL_PORT;
  return { port, token };
}

interface JsonRequestOptions {
  port: number;
  token: string;
  method: 'GET' | 'POST';
  pathname: string;
  body?: unknown;
  timeoutMs?: number;
}

/** Minimal loopback HTTP client (no fetch/undici dependence, easy to audit). */
function requestJson<T>(opts: JsonRequestOptions): Promise<T> {
  const { port, token, method, pathname, body, timeoutMs = 4000 } = opts;
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');

  return new Promise<T>((resolve, reject) => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'x-aiomne-token': token,
    };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.byteLength);
    }

    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', (err) => reject(new LocalAgentError('http', `Local agent response error: ${err.message}`)));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString('utf8');
          // Never include credentials or invitations in error messages.
          if (pathname === '/devices') {
            if (status === 200) {
              try {
                const result = JSON.parse(text);
                if (result?.ok === true && Array.isArray(result.devices)) {
                  resolve(result as T);
                  return;
                }
              } catch { /* sanitized error below */ }
            }
            reject(new LocalAgentError('http', 'Device pairing unavailable', status));
            return;
          }
          if (pathname === '/connection-code') {
            if (status === 200) {
              try {
                const result = JSON.parse(text);
                if (result?.ok === true && typeof result.code === 'string') {
                  resolve(result as T);
                  return;
                }
              } catch { /* sanitized error below */ }
            }
            reject(new LocalAgentError('http', 'Connection code unavailable', status));
            return;
          }
          if (status === 401 || status === 403) {
            reject(new LocalAgentError('unauthorized', `Local agent rejected the token (HTTP ${status}). Restart the agent to re-issue ~/.aiomne/local-token.json.`));
            return;
          }
          if (status < 200 || status >= 300) {
            let detail = text.trim().slice(0, 240);
            try {
              const body = JSON.parse(text) as Record<string, unknown>;
              if (typeof body.error === 'string' && body.error) detail = body.error;
            } catch {
              /* keep the raw text snippet */
            }
            reject(new LocalAgentError('http', `Local agent returned HTTP ${status}${detail ? `: ${detail}` : ''}`));
            return;
          }
          try {
            const parsed = JSON.parse(text) as unknown;
            const envelope = asRecord(parsed);
            if (envelope && envelope.ok === false) {
              const reason = typeof envelope.error === 'string' && envelope.error ? envelope.error : 'local agent reported an error';
              reject(new LocalAgentError('http', `Local agent error: ${reason}`));
              return;
            }
            resolve(parsed as T);
          } catch (err) {
            if (err instanceof LocalAgentError) reject(err);
            else reject(new LocalAgentError('invalid', 'Local agent returned a non-JSON response.'));
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new LocalAgentError('timeout', `Local agent did not answer ${pathname} within ${timeoutMs}ms.`));
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err instanceof LocalAgentError) {
        reject(err);
        return;
      }
      const code = err.code ?? '';
      if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND' || code === 'EADDRNOTAVAIL') {
        reject(new LocalAgentError('not_running', `Agent is not listening on 127.0.0.1:${port} (${code}). Start it with "npm run dev:agent".`));
        return;
      }
      reject(new LocalAgentError('http', `Cannot reach the local agent on 127.0.0.1:${port}: ${err.message}`));
    });

    if (payload) req.write(payload);
    req.end();
  });
}

/** Map any thrown error to a stable kind + message for the UI. */
export function toApiError(err: unknown): { kind: string; message: string } {
  if (err instanceof LocalAgentError) return { kind: err.kind, message: err.message };
  return { kind: 'agent', message: (err as Error)?.message ?? String(err) };
}

/** Map a thrown error onto the renderer/tray phase. */
export function phaseFromError(err: unknown): 'not_installed' | 'not_running' | 'unauthorized' | 'error' {
  if (err instanceof LocalAgentError) {
    switch (err.kind) {
      case 'not_installed':
        return 'not_installed';
      case 'not_running':
        return 'not_running';
      case 'unauthorized':
        return 'unauthorized';
      default:
        return 'error';
    }
  }
  return 'error';
}

/** Thin, typed wrapper around the agent's localhost control API. */
export class AgentClient {
  readonly tokenFile: string;

  constructor(tokenFile: string = LOCAL_TOKEN_FILE) {
    this.tokenFile = tokenFile;
  }

  /** Read the current token file (cheap; re-read on every request by design). */
  readToken(): Promise<LocalToken> {
    return readLocalToken(this.tokenFile);
  }

  /** GET /status */
  async getStatus(): Promise<AgentStatus> {
    const { port, token } = await this.readToken();
    const raw = await requestJson<unknown>({ port, token, method: 'GET', pathname: '/status', timeoutMs: 3000 });
    return normalizeStatus(unwrapPayload<RawStatus>(raw, ['status']) as RawStatus);
  }

  /** Only the agent selects and downloads a release. The renderer never supplies a URL or a path. */
  async updateClient(request: unknown): Promise<ClientUpdates> {
    const input = asRecord(request);
    const keys = Object.keys(input ?? {});
    let body: UpdateRequest;
    if (keys.length === 1 && keys[0] === 'enabled' && typeof input?.enabled === 'boolean') body = { enabled: input.enabled };
    else if (keys.length === 1 && keys[0] === 'check' && input?.check === true) body = { check: true };
    else throw new LocalAgentError('invalid', 'Invalid client update request');
    const { port, token } = await this.readToken();
    const response = await requestJson<{ ok?: boolean; updates?: unknown }>({
      port, token, method: 'POST', pathname: '/updates', body, timeoutMs: 8000,
    });
    const updates = response?.ok === true && normalizeUpdates(response.updates);
    if (!updates) throw new LocalAgentError('invalid', 'Invalid client update status');
    return updates;
  }

  async manageDevices(request: unknown): Promise<DeviceList> {
    const input = asRecord(request);
    const fields = Object.keys(input ?? {});
    const validId = typeof input?.id === 'string' && /^[\w-]{22}$/.test(input.id);
    const valid = input && (
      (input.action === 'enableEncryption' && fields.length === 3 && typeof input.hub === 'string' && typeof input.room === 'string') ||
      (input.action === 'list' && fields.length === 1) ||
      (input.action === 'update' && validId && isAgentMode(input.mode) && fields.length === 3) ||
      (input.action === 'revoke' && validId && fields.length === 2) ||
      (input.action === 'create' && isAgentMode(input.mode) && typeof input.name === 'string' &&
        input.name.length <= 80 && (fields.length === 3 || (fields.length === 4 && typeof input.webUrl === 'string')))
    );
    if (!valid) throw new LocalAgentError('invalid', 'Invalid device action');
    const { port, token } = await this.readToken();
    const result = await requestJson<DeviceList>({
      port, token, method: 'POST', pathname: '/devices', body: input, timeoutMs: 15000,
    });
    const devices = result.devices.map(({ id, name, mode, createdAt, expiresAt, pairedAt, online }) =>
      ({ id, name, mode, createdAt, expiresAt, pairedAt, online }));
    const { url, qr, expiresAt } = result;
    return input.action === 'create' ? { devices, url, qr, expiresAt } : { devices };
  }

  /** Only called when the user explicitly requests a clipboard copy. */
  async getConnectionCode(): Promise<string> {
    const { port, token } = await this.readToken();
    const { code } = await requestJson<{ code: string }>({
      port, token, method: 'POST', pathname: '/connection-code', body: {}, timeoutMs: 15000,
    });
    // Never copy an older agent's reusable token, even if it restarted after the status check.
    const address = code.replace(/^aiomne:\/\//, 'wss://');
    if (!/^(?:aiomne|wss?):\/\/[^\s/?#@\\]+(?:\/[^\s?#\\]*)?\?room=aiomne-join-v1&token=join1\.[\w-]{22}\.[\w-]{43}$/.test(code) ||
        !URL.canParse(address)) {
      throw new LocalAgentError('invalid', 'Invalid connection code');
    }
    const url = new URL(address);
    if (url.protocol === 'ws:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
      throw new LocalAgentError('invalid', 'Invalid connection code');
    }
    return code;
  }

  /** GET /config (token is masked by the agent) */
  async getConfig(): Promise<AgentConfig> {
    const { port, token } = await this.readToken();
    const raw = await requestJson<unknown>({ port, token, method: 'GET', pathname: '/config', timeoutMs: 4000 });
    return normalizeConfig(unwrapPayload<RawConfig>(raw, ['config']));
  }

  /** POST /config — persists and makes the agent reconnect. */
  async saveConfig(cfg: ConfigUpdate): Promise<AgentConfig> {
    const { port, token } = await this.readToken();
    const body: Record<string, unknown> = {};
    if (typeof cfg.hub === 'string') body.hub = cfg.hub.trim();
    if (typeof cfg.room === 'string') body.room = cfg.room.trim();
    if (typeof cfg.name === 'string') body.name = cfg.name.trim();
    if (Array.isArray(cfg.tags)) body.tags = cfg.tags;
    if (isAgentMode(cfg.mode)) body.mode = cfg.mode;
    // The token is write-only: only send it when the user actually entered one.
    if (typeof cfg.token === 'string' && cfg.token.length > 0) body.token = cfg.token;
    // E2E is a normal (plaintext) setting: send '' explicitly to disable it.
    if (typeof cfg.e2e === 'string') body.e2e = cfg.e2e.trim();
    // Ask the agent to mint a fresh secret; it answers with the new value.
    if (cfg.generateE2e === true) body.generateE2e = true;
    const joining = cfg.room === 'aiomne-join-v1';
    const raw = await requestJson<unknown>({
      port, token, method: 'POST', pathname: '/config', body, timeoutMs: joining ? 20000 : 8000,
    }).catch(error => {
      // Failed invitations must never be echoed into the desktop log ring.
      if (joining) throw new LocalAgentError('http', 'Could not redeem the computer invitation');
      throw error;
    });
    const envelope = asRecord(raw);
    const candidate = envelope && envelope.config !== undefined ? envelope.config : raw;
    if (looksLikeConfig(candidate)) return normalizeConfig(candidate as RawConfig);
    // Some agent builds ack with { ok: true } only; read the persisted config back.
    return this.getConfig();
  }

  /** POST /mode — local-only permission change (remote UIs cannot do this). */
  async setMode(mode: AgentMode): Promise<AgentMode> {
    const { port, token } = await this.readToken();
    const raw = await requestJson<unknown>({ port, token, method: 'POST', pathname: '/mode', body: { mode }, timeoutMs: 5000 });
    const envelope = asRecord(raw);
    if (envelope) {
      if (isAgentMode(envelope.mode)) return envelope.mode;
      const nested = asRecord(envelope.config);
      if (nested && isAgentMode(nested.mode)) return nested.mode;
    }
    return mode;
  }

  /** GET /metrics — one MetricsSample for the live Overview sparklines. */
  async getMetrics(): Promise<MetricsSample> {
    const { port, token } = await this.readToken();
    const raw = await requestJson<unknown>({ port, token, method: 'GET', pathname: '/metrics', timeoutMs: 3000 });
    return unwrapPayload<MetricsSample>(raw, ['metrics', 'sample', 'data']);
  }
}
