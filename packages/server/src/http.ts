/**
 * HTTP side of the hub: the legacy endpoints, the v1 REST API, and the
 * hand-written OpenAPI document. Everything is plain node:http — no deps.
 */
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@aiomne/protocol';
import { HUB_VERSION, MAX_EVENTS_PER_TOPIC, type Hub } from './hub.js';
import { OPENAPI_DOCUMENT } from './openapi.js';

export interface HttpConfig {
  /** Shared secret; used as the fallback auth check for cross-room lookups. */
  token: string;
  /** Optional built-web-UI directory (SPA fallback) served for non-API paths. */
  staticDir: string | null;
  /** Room reported by /api/v1/connection when the request has no ?room=. */
  room: string;
}

export type HttpHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

export function createHttpHandler(hub: Hub, cfg: HttpConfig): HttpHandler {
  return (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "frame-ancestors 'none'; object-src 'none'; form-action 'self'");
    let url: URL;
    try { url = new URL(req.url || '/', 'http://localhost'); }
    catch { return json(res, 400, { ok: false, error: 'invalid URL' }); }
    const pathname = url.pathname;
    if (url.searchParams.has('token') || url.searchParams.has('e2e'))
      return json(res, 400, { ok: false, error: 'credentials are not accepted in URLs' });
    if (pathname === '/api/peers' || pathname.startsWith('/api/v1/') && pathname !== '/api/v1/health') {
      if (!cfg.token || bearer(req) !== cfg.token)
        return json(res, 401, { ok: false, error: 'valid Authorization bearer required' });
    }

    // ------------------------------------------------------- frozen v1 API
    // The old UI reads these two; keep their exact JSON shape.
    if (pathname === '/api/health') {
      const stats = hub.stats();
      return json(res, 200, {
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        rooms: stats.rooms,
        agents: stats.agents,
        uis: stats.uis,
        uptimeSec: Math.round(process.uptime()),
      });
    }
    if (pathname === '/api/peers') {
      const room = url.searchParams.get('room') || '';
      const token = bearer(req);
      if (!token || !room) return json(res, 401, { ok: false, error: 'room and token required' });
      return json(res, 200, { ok: true, peers: hub.listAgents(room, token) });
    }

    // ------------------------------------------------------------- meta/rest
    if (pathname === '/openapi.json') return json(res, 200, OPENAPI_DOCUMENT);

    if (pathname === '/api/v1/health') {
      const stats = hub.stats();
      return json(res, 200, {
        ok: true,
        version: HUB_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        uptimeSec: Math.round(process.uptime()),
        rooms: stats.rooms,
        agents: stats.agents,
        uis: stats.uis,
        subscriptions: stats.subscriptions,
      });
    }

    if (pathname === '/api/v1/connection') {
      // This privileged bootstrap endpoint is for native administrators.
      // The room E2E key never belongs in a request to the Hub.
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined)
        return json(res, 403, { ok: false, error: 'native client only' });
      const token = bearer(req);
      const room = url.searchParams.get('room') || cfg.room;
      const origin = requestOrigin(req);
      return json(res, 200, {
        ok: true,
        url: `${origin.scheme}://${origin.authority}${origin.prefix}`,
        wsUrl: `${origin.wsScheme}://${origin.authority}${origin.prefix}/ws`,
        room,
        token,
        code: buildConnectionCode(origin.authority, room, token, origin.prefix),
      });
    }

    if (pathname === '/api/v1/agents') {
      const token = bearer(req);
      if (!token) return json(res, 401, { ok: false, error: 'missing Authorization: Bearer <token>' });
      const room = url.searchParams.get('room') || '';
      if (!room) return json(res, 400, { ok: false, error: 'room query parameter required' });
      const agents = hub.listAgents(room, token);
      // `peers` is the name DOCS/PROTOCOL.md uses; `agents` is the explicit alias.
      return json(res, 200, { ok: true, room, count: agents.length, peers: agents, agents });
    }

    const metricsMatch = /^\/api\/v1\/agents\/([^/]+)\/metrics$/.exec(pathname);
    if (metricsMatch) {
      const token = bearer(req);
      if (!token) return json(res, 401, { ok: false, error: 'missing Authorization: Bearer <token>' });
      let agentId: string;
      try {
        agentId = decodeURIComponent(metricsMatch[1] ?? '');
      } catch {
        return json(res, 400, { ok: false, error: 'invalid agent id encoding' });
      }
      const room = url.searchParams.get('room') || '';
      const limitParam = url.searchParams.get('limit');
      const parsedLimit = limitParam === null || limitParam === '' ? MAX_EVENTS_PER_TOPIC : Number(limitParam);
      const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(MAX_EVENTS_PER_TOPIC, Math.floor(parsedLimit))) : MAX_EVENTS_PER_TOPIC;
      if (room) {
        // Room-scoped lookup: same token semantics as /api/peers.
        const result = hub.metricsFor(agentId, limit, { room, token });
        if (!result) return json(res, 404, { ok: false, error: `agent ${agentId} is not online in room ${room}`, code: 'NOT_FOUND' });
        return json(res, 200, { ok: true, ...result, samples: result.events.map((event) => event.data) });
      }
      // Cross-room lookup needs the deployment-wide token.
      if (token !== cfg.token) return json(res, 401, { ok: false, error: 'room query parameter or hub token required' });
      const result = hub.metricsFor(agentId, limit);
      if (!result) return json(res, 404, { ok: false, error: `agent ${agentId} is not online`, code: 'NOT_FOUND' });
      return json(res, 200, { ok: true, ...result, samples: result.events.map((event) => event.data) });
    }

    if (pathname === '/api' || pathname.startsWith('/api/')) return json(res, 404, { ok: false, error: 'not found' });
    return serveStatic(req, pathname, res, cfg.staticDir);
  };
}

/* ---------------------------------------------------------------- helpers */

function bearer(req: http.IncomingMessage): string {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

/**
 * Build the single copy-paste code:
 *   aiomne://host[:port]?room=<room>&token=<token>
 * The scheme-less aiomne:// form is transport-agnostic; clients map it to
 * ws:// for local hosts and wss:// otherwise (see the web UI's parser).
 */
export function buildConnectionCode(
  authority: string,
  room: string,
  token: string,
  prefix = '',
): string {
  return `aiomne://${cleanAuthority(authority)}${normalizePrefix(prefix)}?room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`;
}

/** Resolve the public http(s)/ws(s) origin of a request (proxy-aware). */
function requestOrigin(req: http.IncomingMessage): {
  scheme: 'http' | 'https';
  wsScheme: 'ws' | 'wss';
  authority: string;
  prefix: string;
} {
  // A reverse proxy terminates TLS, so trust its first X-Forwarded-* values.
  // X-Forwarded-Prefix = the public path this hub is mounted under, e.g.
  // "/aiomne" when an outer proxy strips that prefix.
  const forwardedProto = firstHeader(req.headers['x-forwarded-proto']).toLowerCase();
  const scheme = forwardedProto === 'https' ? 'https' : 'http';
  const authority = cleanAuthority(firstHeader(req.headers['x-forwarded-host']) || firstHeader(req.headers.host));
  const prefix = normalizePrefix(firstHeader(req.headers['x-forwarded-prefix']));
  return { scheme, wsScheme: scheme === 'https' ? 'wss' : 'ws', authority, prefix };
}

/** '' or '/something' (no trailing slash). */
function normalizePrefix(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed === '/') return '';
  return '/' + trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
}

/** First value of a possibly comma-joined / multi-valued proxy header. */
function firstHeader(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
  return raw.split(',')[0]?.trim() ?? '';
}

/** Keep just host[:port] from an authority-ish header, with a safe fallback. */
function cleanAuthority(raw: string): string {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  return trimmed || 'localhost';
}

function json(res: http.ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

/** Serve a built web UI from `--static <dir>` (SPA fallback to index.html). */
function serveStatic(
  req: http.IncomingMessage,
  pathname: string,
  res: http.ServerResponse,
  staticDir: string | null,
): void {
  if (!staticDir) return json(res, 404, { ok: false, error: 'no static dir configured' });
  let rel: string;
  try { rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname); }
  catch { return json(res, 400, { ok: false, error: 'invalid path' }); }
  const forbidden = () => json(res, 403, { ok: false, error: 'forbidden' });
  if (/[\\:\x00]/.test(rel) || rel.split('/').some(part => part.startsWith('.'))) return forbidden();
  const root = path.resolve(staticDir);
  const child = (parent: string, file: string) => {
    const sub = path.relative(parent, file);
    return sub && !path.isAbsolute(sub) && sub !== '..' && !sub.startsWith('..' + path.sep);
  };
  const file = path.join(root, rel);
  if (!child(root, file)) return forbidden();
  // Resolve both direct assets and the SPA fallback before serving them.
  // A symbolic link must not expose a neighbouring Hub data directory.
  void (async () => {
    const resolved = await fs.promises.realpath(root);
    const asset = await fs.promises.realpath(file).catch(() => fs.promises.realpath(path.join(root, 'index.html')));
    if (!child(resolved, asset)) return forbidden();
    sendStaticFile(req, res, asset, await fs.promises.readFile(asset));
  })().catch(() => json(res, 404, { ok: false, error: 'not found' }));
}

/**
 * Cache policy for the served UI.
 *
 * The shell (`index.html`) must never be reused from cache: it names the
 * content-hashed bundle, so a cached shell keeps a browser on an old build
 * forever (and an old UI keeps showing a stale session list). Vite's hashed
 * assets under `/assets/` are immutable instead.
 */
function sendStaticFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  file: string,
  buf: Buffer,
): void {
  const ext = path.extname(file).toLowerCase();
  const headers: Record<string, string | number> = {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': isImmutableAsset(file) ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  try {
    const st = fs.statSync(file);
    headers['last-modified'] = st.mtime.toUTCString();
    headers.etag = `W/"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
  } catch {
    /* a deploy can replace the file between read and stat: serve without validators */
  }
  const inm = req.headers['if-none-match'];
  if (typeof headers.etag === 'string' && inm === headers.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
  res.end(buf);
}

/** Vite emits `assets/<name>-<hash8+>.<ext>`: safe to cache for a year. */
function isImmutableAsset(file: string): boolean {
  const normalized = file.replace(/\\/g, '/');
  return /\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.(?:js|css|woff2?|png|svg|jpe?g|webp|gif)$/.test(normalized);
}
