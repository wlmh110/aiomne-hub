// AIOmne bridge (DSH host plugin).
//
// The Codex-style single-writer rule makes a second DSH process unusable for a
// session the desktop app already holds: `--profile headless`/`acp` refuse the
// session's agent preset and cannot take its write lease. This plugin runs
// *inside* the host process that owns the session and accepts one loopback
// request — `POST /aiomne/prompt {sessionId, text}` — then hands the text to the
// live agent with `followup()`, exactly like the chat UI. No second writer, no
// preset copy, no token to extract from DSH: the token is ours, in
// `~/.aiomne/dsh-bridge.json` (mode 0600 on POSIX).
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse } from 'node:path';

export const name = 'aiomne-bridge';

/** The host services this plugin needs: the HTTP server and the live agent registry. */
export const inject = ['webServer', 'agents', 'attachments'];

/** Route path the AIOmne agent calls. */
const PATH = '/aiomne/prompt';
const STATE_DIR = join(homedir(), '.aiomne');
const DISCOVERY = join(STATE_DIR, 'dsh-bridge.json');

/** Load the bridge token, creating one on first use. */
function loadToken() {
  try {
    const parsed = JSON.parse(readFileSync(DISCOVERY, 'utf8'));
    if (typeof parsed?.token === 'string' && parsed.token.length >= 32) return parsed.token;
  } catch {
    /* first run: mint a token */
  }
  return randomBytes(32).toString('hex');
}

/** Publish port + token so AIOmne can find this endpoint without probing ports. */
function publish(port, token, workspaceApi) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(DISCOVERY, JSON.stringify({
      token, port, path: PATH, since: new Date().toISOString(), ...(workspaceApi ? { workspaceApi: 1 } : {}),
    }), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    /* discovery is best effort: the endpoint still works without it */
  }
}

// 20 MiB of images expands to ~27 MiB as Base64. Bound the encoded request
// as well as each decoded attachment. Decode UTF-8 once across chunk boundaries.
async function readJson(req) {
  const parts = [];
  let bytes = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += part.length;
    if (bytes > 30 * 1024 * 1024) throw new Error('body too large');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
}

function send(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function bridgeRejection(req, token) {
  const address = req.socket?.remoteAddress?.toLowerCase();
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') {
    return { status: 403, error: 'loopback only' };
  }
  if (req.method !== 'POST') return { status: 405, error: 'POST only' };
  const supplied = req.headers?.['x-aiomne-token'];
  if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(token) ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) {
    return { status: 401, error: 'unauthorized' };
  }
}

function userMessage(content) {
  return { id: randomUUID(), role: 'user', content, source: { kind: 'user' } };
}

const workspaceServices = ['workspaceRegistry', 'sessionController', 'sessionPersistence', 'agents'];
function workspaceHost(ctx) {
  const [registry, controller, persistence, agents] = workspaceServices.map(key => ctx[key] ?? ctx.get?.(key));
  if (typeof registry?.create === 'function' && typeof controller?.create === 'function' &&
      typeof persistence?.list === 'function' && typeof agents?.get === 'function') {
    return { registry, controller, persistence, agents };
  }
}

function absolute(value) {
  // Reject drive-relative and root-relative Windows paths.
  return typeof value === 'string' && isAbsolute(value) && (process.platform !== 'win32' || parse(value).root.length > 1);
}

async function workspaceRequest(host, body, res) {
  if (!host) return send(res, 503, { ok: false, error: 'DSH workspace services unavailable' });
  const { mode, cwd, text } = body;
  if (!absolute(cwd) || body.attachments !== undefined ||
      (mode === 'create' && (body.sessionId !== undefined || typeof text !== 'string' || text.length > 256 * 1024)) ||
      (mode === 'attach' && (text !== undefined || typeof body.sessionId !== 'string' || !body.sessionId.trim()))) {
    return send(res, 400, { ok: false, error: 'invalid workspace request' });
  }
  let directory;
  try {
    directory = await realpath(cwd);
    if (!(await stat(directory)).isDirectory()) throw new Error('not a directory');
  } catch {
    return send(res, 400, { ok: false, error: 'cwd must be an existing directory' });
  }

  if (mode === 'attach') {
    // Validate the durable header before even creating a Workspace. Never
    // resume the Agent, acquire its writer lease, or touch its inbox.
    const sessionId = body.sessionId;
    try {
      const snapshots = await host.persistence.list();
      const header = snapshots.find(s => s.header?.id === sessionId)?.header;
      if (!header) return send(res, 404, { ok: false, error: 'persisted session not found' });
      if (header.origin === 'subagent' || !absolute(header.cwd) || await realpath(header.cwd) !== directory) {
        return send(res, 409, { ok: false, error: 'session cannot be attached to this workspace' });
      }
      const workspace = await host.registry.create(directory);
      await workspace.attachSession(sessionId);
      return send(res, 200, { ok: true, sessionId, attached: true });
    } catch {
      return send(res, 409, { ok: false, error: 'could not register the persisted session' });
    }
  }

  // sessionController creates and attaches the new Session using the desktop
  // preset and model. Never create a second Session after a partial failure.
  let sessionId;
  try {
    const workspace = await host.registry.create(directory);
    if (!workspace?.id) throw new Error('workspace unavailable');
    const created = await host.controller.create({ workspaceId: workspace.id });
    if (typeof created?.sessionId !== 'string' || !created.sessionId.trim()) throw new Error('missing session id');
    sessionId = created.sessionId;
    if (text.trim()) {
      const agent = host.agents.get(sessionId);
      await agent.followup(userMessage([{ type: 'text', text }]));
    }
  } catch (error) {
    if (!sessionId && error?.code === 'session/workspace-attach-failed' && typeof error.details?.sessionId === 'string') {
      sessionId = error.details.sessionId;
    }
    return send(res, 502, {
      ok: false, ...(sessionId ? { sessionId } : {}), delivered: false,
      error: sessionId ? 'session created, delivery unconfirmed' : 'desktop session creation unconfirmed',
    });
  }
  return send(res, 200, { ok: true, sessionId, delivered: !!text.trim() });
}

/**
 * @param ctx - host context (`webServer`, `agents` injected).
 */
export function apply(ctx) {
  const token = loadToken();
  const port = ctx.webServer.port;
  let host;
  let active = true;

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: PATH,
      // DSH 0.3 defaults to a browser Peer before dispatch. Only a request
      // authenticated by this bridge can use this route without that Peer.
      auth: req => bridgeRejection(req, token) ? 'deny' : 'anonymous',
      handler: async (req, res) => {
        // Older hosts dispatch directly. Check again before reading any body.
        const rejected = bridgeRejection(req, token);
        if (rejected) return send(res, rejected.status, { ok: false, error: rejected.error });
        let payload;
        try {
          payload = await readJson(req);
        } catch (error) {
          send(res, 400, { ok: false, error: String(error?.message ?? error) });
          return;
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return send(res, 400, { ok: false, error: 'expected a JSON object' });
        }
        if (payload.mode === 'create' || payload.mode === 'attach') return workspaceRequest(host, payload, res);
        if (payload.mode !== undefined && !['prompt', 'queue', 'steer'].includes(payload.mode)) {
          return send(res, 400, { ok: false, error: 'invalid mode' });
        }
        const sessionId = String(payload.sessionId ?? '').trim();
        const text = String(payload.text ?? '');
        const mode = payload.mode === 'queue' || payload.mode === 'steer' ? payload.mode : 'prompt';
        const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
        if (!sessionId || (!text.trim() && !attachments.length)) {
          send(res, 400, { ok: false, error: 'sessionId and text (or one attachment) are required' });
          return;
        }
        // The host's own live agent: it holds the session's write handle and the
        // recorded agent preset, so this is exactly the path the chat UI uses.
        let agent = ctx.agents.get(sessionId);
        let resumed = false;
        if (!agent) {
          // Not open in the app right now. Resume it here instead of failing:
          // this host composes the session's recorded preset, which a second dsh
          // process cannot, so the send still goes through the owner process.
          try {
            const handle = await ctx.agents.resume({ resumeSessionId: sessionId });
            agent = handle.agent;
            resumed = true;
          } catch (error) {
            send(res, 409, { ok: false, error: `cannot resume this session: ${String(error?.message ?? error)}` });
            return;
          }
        }
        try {
          // Images ride the host's own attachment store: it validates, normalizes
          // and durably commits them, and the message cites the returned refs.
          const content = text.trim() ? [{ type: 'text', text }] : [];
          if (attachments.length) {
            const store = ctx.get('attachments');
            if (store === undefined || typeof store.saveImages !== 'function') {
              send(res, 503, { ok: false, error: 'the app has no attachment store; images cannot be attached here' });
              return;
            }
            if (attachments.length > 8) return send(res, 400, { ok: false, error: 'too many images' });
            let total = 0;
            const images = [];
            for (const item of attachments) {
              const name = typeof item?.name === 'string' ? item.name : '';
              const mime = typeof item?.mime === 'string' && item.mime ? item.mime : 'image/png';
              const data = item?.dataBase64;
              if (typeof data !== 'string' || !data) {
                send(res, 400, { ok: false, error: `attachment ${name || '(unnamed)'} has no bytes` });
                return;
              }
              if (!mime.startsWith('image/')) {
                send(res, 415, { ok: false, error: `only images can be attached through the bridge (got ${mime})` });
                return;
              }
              const buffer = Buffer.from(data, 'base64');
              total += buffer.length;
              if (!buffer.length || buffer.length > 8 * 1024 * 1024 || total > 20 * 1024 * 1024) {
                return send(res, 400, { ok: false, error: 'invalid image or size above 8 MiB per image / 20 MiB total' });
              }
              images.push({ data: buffer, mediaType: mime, ...(name ? { name } : {}) });
            }
            let refs;
            try {
              refs = await store.saveImages(images);
            } catch (error) {
              send(res, 422, { ok: false, error: `image attachment refused: ${String(error?.message ?? error)}` });
              return;
            }
            if (refs.length !== attachments.length) return send(res, 422, { ok: false, error: 'image count mismatch' });
            for (const ref of refs) content.push({ type: 'image', attachment: ref });
          }
          // `followup`/`steer` take a complete UserMessage: the session log stores it
          // verbatim, and request assembly requires `role`; a payload without it
          // poisons every later turn of the session with a 422 "missing field role".
          const message = userMessage(content);
          // steer = next-step input into the running turn; prompt/queue = the
          // agent's next turn (queued while a turn is in flight).
          if (mode === 'steer') await agent.steer(message);
          else await agent.followup(message);
          send(res, 200, { ok: true, sessionId, mode, delivered: true, resumed, images: attachments.length });
        } catch (error) {
          send(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      },
    });
    publish(port, token, false);
    return () => { active = false; dispose(); };
  });

  // The desktop controllers can appear after webServer. Keep legacy prompts
  // available even when this host version doesn't compose workspace services.
  if (typeof ctx.inject === 'function') {
    ctx.inject(workspaceServices, child => {
      child.effect(() => {
        const current = workspaceHost(child);
        host = current;
        publish(port, token, !!host);
        return () => {
          if (host !== current) return;
          host = undefined;
          if (active) publish(port, token, false);
        };
      });
    });
  } else {
    host = workspaceHost(ctx);
    if (host) publish(port, token, true);
  }
}
