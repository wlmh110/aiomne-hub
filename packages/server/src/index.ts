// Hub: routes frames between agents and any number of UI clients.
// One process, one port. UIs are replaceable — they only speak the protocol in
// @aiomne/protocol (packages/protocol/src/index.ts is the written contract).
//
//   HTTP  /api/health, /api/peers (frozen v1)  |  /api/v1/*  |  /openapi.json
//   WS    /ws  — hello, cmd/result, sub/sub_ok/event/unsub, gap, ping/pong
//
// v2 additions live in hub.ts (routing/replay/backpressure) and http.ts (REST).
//
// "Easy connect": the hub can start with no token configured. It resolves one
// (--token → AIOMNE_TOKEN → <data>/token.txt → generate + persist) and can
// hand out a single copy-paste aiomne:// connection code (`--show-connection`
// here, GET /api/v1/connection in http.ts).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { DEFAULT_PORT, PROTOCOL_VERSION } from '@aiomne/protocol';
import { HUB_VERSION, Hub, MAX_EVENTS_PER_TOPIC, RING_TTL_MS, STORE_SQLITE_SUPPORTED } from './hub.js';
import { buildConnectionCode, createHttpHandler } from './http.js';

/* ------------------------------------------------------------------ config */

type StoreKind = 'memory' | 'sqlite';

/** Room advertised in connection strings unless the operator passes --room. */
const DEFAULT_ROOM = 'main';

interface Config {
  port: number;
  host: string;
  token: string;
  staticDir: string | null;
  allowedRooms: Set<string> | null;
  store: StoreKind;
  /** Hub state directory (holds token.txt): --data flag or AIOMNE_DATA. */
  dataDir: string;
  /** Room named by --show-connection and the /api/v1/connection default. */
  room: string;
  /** --show-connection / --print-connection: print the code and exit. */
  showConnection: boolean;
}

/** Read AIOMNE_<name>, falling back to legacy AIDESKHIV_<name> / FLEETKIT_<name>. */
function envOr(name: string): string | undefined {
  return process.env[`AIOMNE_${name}`] ?? process.env[`AIDESKHIV_${name}`] ?? process.env[`FLEETKIT_${name}`];
}

function parseArgs(argv: string[]): Config {
  const cfg: Config = {
    port: Number(envOr('PORT') || DEFAULT_PORT),
    host: envOr('HOST') || '0.0.0.0',
    token: envOr('TOKEN') || '',
    staticDir: envOr('STATIC') || null,
    allowedRooms: null,
    store: envOr('STORE') === 'sqlite' ? 'sqlite' : 'memory',
    dataDir: envOr('DATA') || path.join(process.cwd(), 'data'),
    room: envOr('ROOM') || DEFAULT_ROOM,
    showConnection: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${a} requires a value`);
      return value;
    };
    if (a === '--port') cfg.port = Number(next());
    else if (a === '--host') cfg.host = next();
    else if (a === '--token') cfg.token = next();
    else if (a === '--data') cfg.dataDir = next();
    else if (a === '--room') cfg.room = next();
    else if (a === '--static') cfg.staticDir = next();
    else if (a === '--rooms') cfg.allowedRooms = new Set(next().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--store') cfg.store = next() === 'sqlite' ? 'sqlite' : 'memory';
    else if (a === '--show-connection' || a === '--print-connection') cfg.showConnection = true;
    else if (a === '--help' || a === '-h') {
      console.log(`aiomne-hub — headless hub for agents and UIs (protocol v${PROTOCOL_VERSION})

Usage: aiomne-hub [options]

  --token <secret>   shared room token (default: from AIOMNE_TOKEN, the token
                     file, or freshly generated + persisted)
  --data <dir>       state directory for token.txt (default ./data, env AIOMNE_DATA)
  --port <n>         listen port (default ${DEFAULT_PORT}, env AIOMNE_PORT)
  --host <addr>      bind address (default 0.0.0.0)
  --room <name>      room advertised in connection strings (default ${DEFAULT_ROOM})
  --rooms <a,b>      restrict to these room names (default: any)
  --static <dir>     also serve a built web UI from <dir>
  --store <kind>     memory (default) | sqlite (accepted, not implemented yet)
  --show-connection  print an aiomne:// connection code containing the token and exit
                     (alias: --print-connection)

Token resolution order: --token flag → AIOMNE_TOKEN env → <data>/token.txt
→ generate 32 random bytes hex and persist them (0600 on POSIX). Startup
logs show the location of a newly generated token, never the token itself.

REST: GET /api/health, /api/peers (v1) · GET /api/v1/health, /api/v1/connection,
      /api/v1/agents, /api/v1/agents/:id/metrics, /openapi.json
WS:   /ws (hello, cmd/result, sub/sub_ok/event/unsub, gap, ping/pong)
`);
      process.exit(0);
    }
  }
  return cfg;
}

function log(msg: string): void {
  console.log(`${new Date().toISOString()} ${msg}`);
}

/* -------------------------------------------------------- token bootstrap */

/**
 * Resolve the room token: --token flag → AIOMNE_TOKEN env → token file
 * → generate + persist. The file is `<data>/token.txt`; a non-empty existing
 * file is reused, so restarts keep the same token. Do not replace a file
 * we could not read or start a hub with an unrecoverable token.
 */
function resolveToken(cfg: Config, announce: (message: string) => void): string {
  const file = path.join(cfg.dataDir, 'token.txt');
  // Priorities 1 + 2: parseArgs folded --token over AIOMNE_TOKEN, so a
  // non-empty token here already means the operator configured one.
  if (cfg.token) return cfg.token;

  // Priority 3: reuse the token a previous run persisted.
  let fromFile = '';
  try {
    fromFile = fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`[hub] cannot read ${displayPath(file)}: ${messageOf(err)}. Check permissions or set AIOMNE_TOKEN.`);
    }
  }
  if (fromFile) return fromFile;

  // Priority 4: nothing configured anywhere - mint one and save it.
  const token = randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, token, { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true });
    try {
      if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    } catch {
      /* best effort - the mode option set it on create, an existing file is chmod-ed */
    }
    announce(`[hub] generated a room token and saved it to ${displayPath(file)}. Keep this file private.`);
  } catch (err) {
    throw new Error(
      `[hub] cannot save ${displayPath(file)}: ${messageOf(err)}. Set AIOMNE_TOKEN or choose a writable --data directory.`,
    );
  }
  return token;
}

/** Show a path relative to the cwd when it lives under it, else absolute. */
function displayPath(file: string): string {
  const rel = path.relative(process.cwd(), file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* ----------------------------------------------------- connection strings */

/** host:port to advertise in a connection code (bind-all address → localhost). */
function advertisedAuthority(cfg: Config): string {
  const bindAll = !cfg.host || cfg.host === '0.0.0.0' || cfg.host === '::' || cfg.host === '*';
  const host = bindAll ? 'localhost' : cfg.host;
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${bracketed}:${cfg.port}`;
}

/* --------------------------------------------------------------- http + ws */

const cfg = parseArgs(process.argv.slice(2));
if (cfg.staticDir && !cfg.showConnection) {
  // Keep generated secrets and encrypted grants outside the public tree,
  // including when the operator used a symbolic link for either directory.
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const rel = path.relative(fs.realpathSync(cfg.staticDir), fs.realpathSync(cfg.dataDir));
  if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))
    throw new Error('[hub] --data must be outside the WebUI static directory');
}
cfg.token = resolveToken(cfg, cfg.showConnection ? (message) => console.error(message) : log);

if (cfg.showConnection) {
  // No server start. Bootstrap notices go to stderr so stdout stays exactly
  // one line, and the module ends instead of process.exit() so the write flushes.
  process.stdout.write(`${buildConnectionCode(advertisedAuthority(cfg), cfg.room, cfg.token)}\n`);
} else {
  startHub(cfg);
}

function startHub(config: Config): void {
  const hub = new Hub({ linkFile: path.join(config.dataDir, "links-v1.json"), token: config.token, allowedRooms: config.allowedRooms, log });

  if (config.store === 'sqlite' && !STORE_SQLITE_SUPPORTED) {
    log('--store sqlite is not implemented yet — using in-memory ring buffers (no persistence)');
  }

  const server = createServer(createHttpHandler(hub, { token: config.token, staticDir: config.staticDir, room: config.room }));

  const wss = new WebSocketServer({ noServer: true });
  wss.on('error', (err) => log(`ws server error: ${err.message}`));
  wss.on('connection', (ws, req) => hub.onConnection(ws,
    req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined));

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  server.listen(config.port, config.host, () => {
    log(`aiomne hub v${HUB_VERSION} listening on http://${config.host}:${config.port}  (ws: /ws, protocol v${PROTOCOL_VERSION})`);
    log(`caps negotiation + subscriptions enabled · replay ${MAX_EVENTS_PER_TOPIC} events/topic / ${RING_TTL_MS / 60_000} min`);
    if (config.staticDir) log(`serving web UI from ${config.staticDir}`);
    log(`connection code: run "aiomne-hub --show-connection" (room ${config.room}) or GET /api/v1/connection with the token`);
  });
}
