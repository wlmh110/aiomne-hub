# AIOmne protocol v2

The one contract every UI, agent and test speaks. TS types live in
`packages/protocol/src/index.ts`; this file is the prose version.

```
        +-----------+      ws /ws       +-----------+      ws /ws
        |  your UI  | <---------------> |    hub    | <--------------> agent (per machine)
        +-----------+   JSON frames     +-----------+   JSON frames
                                            |
                                        HTTP /api/v1/*
```

- One hub; agents connect **out** (nothing listens on a monitored machine, except
  the agent's localhost-only control API for the desktop app).
- Any number of UIs at once. The hub routes and buffers streams; it does not
  store conversations.
- Protocol version: `2`. The hub closes v1 clients with `4005`.

## 1. Handshake

### Paired browsers and single-session guests

Use HTTPS and WSS outside loopback. Preserve the browser Origin on upgrades. A browser connects through a device or share handshake. The deployment token and room E2E key stay out of the web app.

1. A connected native Agent advertising `e2e: 1` and `device.pair: 1` issues `device.manage` (list, create, update or revoke) on the authenticated Agent socket. The Hub scopes it to that room and replies with `device.result`. The Agent supplies two sealed envelopes, a one-time box for the browser and a device grant for the room's trusted Agents. The QR code and URL fragment are made locally. The Hub fixes the claim window at ten minutes.
2. A browser generates a non-exportable P-256 signing key and sends `link.open` with `kind: "pair"`, id, proof and the base64url SPKI public key. A successful snapshot binds the public key and removes the one-time proof digest, invitation deadline and stored box. The browser gets the box once in `link.ready` and stores the independent device key and private key in IndexedDB. The invitation deadline never limits an already bound device.
3. Subsequent connections send `device.hello` with id. The Hub sends `device.challenge` with a fresh nonce for that socket. The SDK returns `device.auth` with the Web Crypto ECDSA P-256/SHA-256 signature over UTF-8 `aiomne.device.v1/<id>/<nonce>`. A successful `hello_ok` carries the eligible peers and effective permissions. Close code 4003 ends the authorization. Code 4102 requires reauthentication after a permission change. Ordinary transport loss preserves the identity.
4. The Hub attaches the stored device grant to calls and subscriptions. The Agent verifies its room, device, permission, target and operation. The lower of machine and device modes applies. Writes carry the current Agent connection channel, browser stream and sequence. Device results and events identify the original request IV in the encrypted payload. Device subscriptions skip the room replay ring. Terminal streams require full access. Paired browsers can only access their own terminal and watch handles.
5. A paired browser manages its own `hub.link.create/list/update/revoke` records. A visitor redeems a `share` link once, then reconnects with a scoped ticket in the same tab. Guest operations are limited to `share.read`, `share.file` and, where allowed, `share.send`. Guests never join the room roster. The owner list reflects current permissions. A suspended write grant sets `writeLimited`, allowing the owner to save a permanent read-only setting. Revoking a device also invalidates its shares.

The Hub persists invitation and share state in the private data directory. Run a single writer. See [pairing and migration](SHARING.md) and [security considerations](SECURITY-REVIEW.md).

#### Session attachments

- Read-only guests can open supported regular files explicitly linked by the assistant inside the project. The Agent enforces a 64 MiB limit per file. Original messages may contain local paths.
- For external files and direct children of linked directories, the paired owner calls `ai.shareAttachments` with `{ provider, id }` on the original Agent. It checks the latest 500 assistant messages and offers at most 64 files per directory and 128 in total, without recursion. The owner selects individual versions. The sealed `session.v1` grant carries up to 128 selected IDs in `extraFiles`. An absent or empty list grants no additional files. Changed files require a new selection.
- `share.read` may return `files: [{ ref, href, name }]` on an assistant message. A guest requests metadata with `share.file` and `{ ref, offset: 0, len: 0 }`, then reads chunks of up to 384 KiB with `{ ref, offset, len, version }` using the returned version. The Agent checks the link, session, authorization and file version. Guests cannot supply a path or browse a directory.
- The WebUI sends `prevGrantIv` from the current grant's `enc.iv` on `hub.link.update`. The Hub rejects a stale IV. Only selection changes set `attachmentsChanged: true`. The Hub increments `attachmentsRevision` (absent means zero), cancels pending guest file reads and reports the revision in `link.status` and `link.ready`. Guests refresh attachment references when the revision changes. The Hub sees this metadata and relays encrypted candidate lists, grants and file contents. Revocation cannot recall delivered copies.

### Native clients and Agents

Send within 10 s of opening the socket:

```jsonc
// Trusted native client only
{ "type": "hello", "role": "ui", "room": "main", "token": "<secret>", "client": "my-ui" }

// Agent
{ "type": "hello", "role": "agent", "room": "main", "token": "<secret>",
  "agent": {
    "id": "uuid", "name": "desk-1", "os": "win32", "arch": "x64",
    "tags": ["home"], "version": "0.1.0", "mode": "edit",
    "caps": { "sys.info": 1, "exec": 1, "metrics.stream": 1, "pty": 1, "fs.write": 1,
              "sessions": 1, "sessions.search": 1, "proc": 1, "svc": 1, "logs": 1, "fs.watch": 1 }
  } }
```

`caps` is **capability → version**. A UI must gate its panels on this map; never
assume an op exists. Keys (v2): `sys.info`, `exec`, `fs.read`, `fs.write`,
`fs.manage`, `fs.watch`, `sessions`, `sessions.search`, `metrics`,
`metrics.stream`, `proc`, `svc`, `pty`, `logs`.

Answer:

```jsonc
{ "type": "hello_ok", "protocolVersion": 2, "self": "…", "peers": [AgentInfo, …] }
{ "type": "peers", "peers": [AgentInfo, …] }          // whenever the roster changes
```

Close codes: `4001` no hello in time · `4002` missing room · `4003` bad token ·
`4004` room not allowed · `4005` protocol/`caps` shape mismatch (a v1 agent
sending an array). Rooms are isolated by `sha256(room + "\0" + token)`.

## 2. Requests

```jsonc
{ "type": "cmd", "id": "r1", "to": "<agent id | hub>", "op": "proc.list", "args": { "limit": 20 } }
{ "type": "result", "id": "r1", "ok": true, "data": { … } }
{ "type": "result", "id": "r1", "ok": false, "error": "…", "err": { "code": "MODE_DENIED", "message": "…", "retriable": false } }
```

- `id` is chosen by the UI and echoed back; results go to the UI that asked.
- `to: "hub"` is answered by the hub (`hub.peers`, `hub.ping`, `hub.info`).
- `{ "type": "cancel", "id": "r1" }` asks the agent to stop (best effort).
- `ping` → `pong` keep-alive every ~20 s.

Error codes: `BAD_REQUEST`, `UNKNOWN_OP`, `UNKNOWN_AGENT`, `UNKNOWN_TOPIC`,
`MODE_DENIED`, `NOT_FOUND`, `TIMEOUT`, `BUSY`, `UNSUPPORTED`, `INTERNAL`.

## 3. Subscriptions (streams)

```jsonc
// UI → hub. "since" = the last seq you already have (exclusive).
{ "type": "sub", "id": "s1", "to": "<agent id>", "topic": "metrics",
  "args": { "intervalMs": 1000 }, "since": 1234 }

// hub → UI. subId is the routing id; use it for unsub. seq = first seq you'll get.
{ "type": "sub_ok", "id": "s1", "subId": "8b1c…", "seq": 1235 }

// events
{ "type": "event", "subId": "8b1c…", "topic": "metrics", "seq": 1235, "data": { … } }

// the hub could not replay the requested range (slow client / buffer expired)
{ "type": "gap", "subId": "8b1c…", "from": 1000, "to": 1234 }

{ "type": "unsub", "subId": "8b1c…" }
```

Topics:

| topic | data | notes |
|---|---|---|
| `metrics` | `MetricsSample` | `args.intervalMs` (default 1000) |
| `logs` | `{ level, msg, ts }` | agent log tail |
| `pty.<id>` | `{ data: base64 }` chunks, then `{ exit: number }` | full access, created by `pty.create` |
| `watch.<id>` | `{ event: "add"\|"change"\|"unlink", path }` | created by `fs.watch.start` |
| `ai.session` | `AiEvent` | `args: { provider, id }` selects one conversation |

**Transport sequence.** The hub assigns each event frame a monotonic `seq`
per (agent, topic). Buffered topics use this sequence for replay across
reconnects, even when the agent restarts its own numbering.

`since` is **exclusive** (the last seq you already saw). `sub_ok.seq` is the
first seq you will receive: the first replayed event, or the next live one. If
the requested range has fallen out of the buffer you get `gap {from, to}` first
and the replay starts at `to + 1`. So a reconnect is just
`sub(topic, since = lastSeen)`.

The hub keeps up to 300 events per (agent, buffered topic) for 5 minutes.
If a UI socket's buffered amount exceeds 8 MB the hub drops events and sends
`gap`.

**AI conversation replay.** For `ai.session`, the subscription frame's
`since` is the last durable `AiEvent.seq` for the selected provider and
conversation. The hub forwards that cursor to the agent and keeps no replay
buffer for this topic. The agent supplies transcript events after the cursor
and forwards live activity. After a gap or reconnect, refresh the selected
conversation and resubscribe using its last durable event. Transport sequence
numbers and transient live events do not advance the transcript cursor.

## 4. Ops

The mode column gives the minimum required access. `plan` allows reads, `edit`
adds AI actions and file writes (including deletion), and `bypass` also allows
direct command execution, terminal control, process termination and service
changes. Both the Hub and Agent check full access before dispatch. An Agent
advertises `mode.editRestricted: 1` when it enforces this locally. AI tools
retain their own sandbox and approval rules. File access uses the Agent's OS
account, so only grant edit access to trusted clients.

### Host

| op | args | data | mode |
|---|---|---|---|
| `sys.info` | — | `SysInfo` | any |
| `metrics.snapshot` | — | `MetricsSample` | any |
| `log.tail` | `{ limit? }` | `{ lines: { level, msg, ts }[] }` | any |

### Processes / services

| op | args | data | mode |
|---|---|---|---|
| `proc.list` | `{ sort?: "cpu"\|"mem", limit? }` | `{ processes: ProcInfo[], total }` | any |
| `proc.kill` | `{ pid, force? }` | `{ pid, killed }` | bypass |
| `svc.list` | `{ filter? }` | `{ services: ServiceInfo[] }` | any |
| `svc.control` | `{ name, action: "start"\|"stop"\|"restart" }` | `{ name, state }` | bypass |

### Shell / terminal

| op | args | data | mode |
|---|---|---|---|
| `exec` | `{ command, cwd?, timeoutMs? }` | `{ stdout, stderr, code, durationMs, timedOut }` | bypass |
| `pty.list` | — | `{ ptys }` | bypass |
| `pty.create` | `{ shell?, cwd?, cols?, rows? }` | `{ id }` | bypass |
| `pty.write` | `{ id, data }` | `{}` | bypass |
| `pty.resize` | `{ id, cols, rows }` | `{ supported }` | bypass |
| `pty.kill` | `{ id }` | `{}` | bypass |

PTY note: the agent uses a **real pseudo-terminal** — `node-pty` (ConPTY on
Windows, forkpty on POSIX) — so colours, cursor movement, resize and full-screen
TUIs work and `pty.resize` reports `supported: true`. If the native module cannot
load, the agent falls back to a piped shell (`supported: false`) and logs a
warning; the op names are unchanged.

### Files

| op | args | data | mode |
|---|---|---|---|
| `fs.list` | `{ path }` | `{ path, entries }` | any |
| `fs.stat` | `{ path }` | `{ path, size, isDir, isFile, mtimeMs, mode }` | any |
| `fs.read` | `{ path, offset?, len? }` | `{ path, data: base64, size, eof }` | any |
| `fs.write` | `{ path, content }` | `{ path, bytes }` | edit |
| `fs.mkdir` | `{ path }` | `{ path }` | edit |
| `fs.rm` | `{ path, recursive? }` | `{ path, removed }` | edit |
| `fs.mv` | `{ from, to }` | `{ from, to }` | edit |
| `fs.watch.start` | `{ path }` | `{ id }` | any |
| `fs.watch.stop` | `{ id }` | `{}` | any |

`~` is expanded on the agent. Reads are capped (4 MB per request); use
offset/len for larger files.

### AI sessions (read-only)

| op | args | data |
|---|---|---|
| `sessions.list` | `{ providers?, limit? }` | `{ sessions: SessionRef[], providers: ProviderStatus[] }` |
| `sessions.get` | `{ provider, id, limit? }` | `{ messages: ChatMessage[], truncated }` |
| `sessions.search` | `{ q, providers?, limit? }` | `{ hits: SearchHit[] }` |

Providers: `codex` (`~/.codex`), `claude` (`~/.claude/projects`), `dsh`
(`~/.dsh`). Titles follow the desktop apps: codex uses `thread_name`, claude and
dsh use the first real user message.

### Continuing a paused Codex queue

Read `resumeCodexQueue` from the Codex provider capabilities. An encrypted,
paired device with write access can request `ai.resumeCodexQueue` with exactly
`{id, queueId, queueVersion}`. Use the session ID and the first entry in
the native queue group from a fresh, complete `ai.session` result. Offer
this action only when the last turn was interrupted and no turn is active.
Do not send a message body, an attachment or a model override in this call.

The Agent rechecks the queue and writer, then requests `thread/queue/start`
by the original submission ID. A confirmed response contains `{id, turnId}`.
On a stale queue, competing owner or uncertain result, refresh the session
and require a new user action. Never replay the input. See the
[Codex integration guide](AI-INTEGRATION.md#continuing-a-thread-open-in-codex).

## 5. HTTP API

`/api/health`, `/api/v1/health` and `/openapi.json` are public. `/api/peers` and the remaining `/api/v1/*` endpoints require `Authorization: Bearer <token>`. Never put `token` or `e2e` in an HTTP query string. `GET /api/v1/connection` and the administrative CLI return only setup metadata (`ok`, `url`, `wsUrl`, `room`).

| method | path | body |
|---|---|---|
| GET | `/api/v1/health` | `{ ok, protocolVersion, rooms, agents, uis, uptimeSec }` |
| GET | `/api/v1/agents?room=main` | `{ ok, peers, agents }` |
| GET | `/api/v1/agents/:id/metrics?limit=300` | `{ ok, events: [{ seq, ts, data }], samples }` |
| GET | `/openapi.json` | OpenAPI 3 description (incl. `x-aiomne-ws`) |
| GET | `/api/health`, `/api/peers` | v1 aliases, kept for compatibility |

If the hub runs with `--static <dir>`, any other path serves that folder (SPA
fallback to `index.html`) — that is how you ship a UI from one port.

## 6. Agent local control API (desktop client)

The agent also listens on **127.0.0.1** (default `8791`) for the desktop client.
It is not part of the peer protocol and is never exposed remotely. Auth: header
`x-aiomne-token`, value from `~/.aiomne/local-token.json`
(`{ "port": 8791, "token": "…" }`, created 0600 on first start).

Without a room token the local API still requires its own token. The agent waits
with `configured: false` and `connected: false`, without opening a Hub socket.
Saving valid settings starts the connection. Only a Hub acknowledgement sets
`connected: true`. Older agents omit `configured`.

| method | path | body |
|---|---|---|
| GET | `/status` | `{ ok, pid, version, id, name, mode, hub, room, configured, connected, peers, caps }` |
| GET | `/config` | `{ ok, config: { id, hub, token: "********", hasToken, room, name, tags, mode } }` |
| POST | `/devices` | native desktop only. Actions `list`, `create`, `update`, `revoke`, or `enableEncryption` on a connected, unencrypted machine with matching Hub and room |
| POST | `/connection-code` | `{}` → `{ ok: true, code }` single-use invitation for another computer, owner client only |
| POST | `/config` | saves locally and connects when configured → `{ ok, config, reconnecting }` |
| POST | `/mode` | `{ mode: "plan"\|"edit"\|"bypass" }` → `{ ok, mode }` |
| GET | `/metrics` | `{ ok, metrics: MetricsSample }` |

The desktop requests a code only on an explicit copy action. The local endpoint
requires the per-machine token, rejects requests with Origin or Sec-Fetch-Site headers, and sends
`Cache-Control: no-store`. It returns 409 before the Hub accepts the connection
or while it reconnects. A connected owner with E2E can request a 10-minute
computer invitation. Installed shells carry it as
`aiomne://host/path?room=aiomne-join-v1&token=join1.<id>.<invite>`.
These are a fixed marker and one-use ticket. The desktop sends the fields
to the local configuration API only. Never send that URL to an HTTP endpoint.
Unencrypted WebSocket invitations are restricted to loopback.

The owner uses `device.manage` with `agent.create` to store a proof and two
encrypted copies of a fresh per-computer grant key. The recipient generates
a P-256 key pair and sends `agent.claim` with the proof and public key.
The Hub consumes the invitation durably before returning `agent.ready`.
Reconnections use `agent.hello`, `agent.challenge`, and `agent.auth`,
signing `aiomne.agent.v1/<id>/<nonce>`. The Hub binds the computer to the
invited room and to `joined-<id>`. It cannot manage devices or sign in as a UI.

On `agent.sync` the owner rewraps missing browser grants with the computer's
key via `agent.grant`. The Hub checks the original grant IV and removes stale
wrappers on permission changes. A missing wrapper closes that route.
`agent.revoke` removes the computer, its routes and associated guest access.

Errors are `{ ok: false, code, error }`. Mode changes are **local-only** by
design: a remote UI can read `mode` from `AgentInfo` but cannot raise it.

## 7. End-to-end encryption

Owner computers in one room use the room E2E key. Invited computers each use a separate grant key. Each browser has an independent key and guests use a per-share key. The Hub sees routing, timing and authorization metadata. Only use trusted WebUI origins and keep native secrets off the website.

- Key: `PBKDF2-SHA256(secret, salt="fleetkit.e2e.v1", 200000)` → AES-256-GCM.
- Encrypted fields: `cmd.args`, `result.data`, `sub.args`, `event.data`.
- Envelope: `{ "enc": { "v": 1, "iv": "<b64>", "ct": "<b64>" } }` (12-byte IV).
- Hub-local ops (`to: "hub"`), `hello`, `peers`, `sub_ok`, `gap`, `ping/pong`
  are never encrypted.
- An agent started with `--e2e` advertises `caps.e2e = 1` and **refuses**
  unencrypted payloads (`BAD_REQUEST`). Device pairing also requires `device.pair: 1`. A legacy Agent without these capabilities is omitted from the paired browser roster.

## 8. Writing another UI

Use the SDK with the device connection recovered from the WebUI's secure origin. Native administrative clients may still supply room credentials privately. Never embed those credentials in a browser or static bundle.

```ts
import { FleetClient } from '@aiomne/client';

const c = new FleetClient({
  url: savedConnection.url, device: savedConnection.device,
  onPeers: (peers) => renderHosts(peers),
});
const peers = await c.connect();                      // AgentInfo[]
const procs = await c.call(peers[0].id, 'proc.list', { limit: 20 });
const sub = c.subscribe(peers[0].id, 'metrics', { intervalMs: 1000 }, {
  onEvent: (sample) => drawChart(sample),
});
// later: sub.close();
```

To verify a new client, connect to the Hub over WebSocket, complete the
protocol v2 handshake and subscribe to a read-only topic. Follow the
[deployment checks](../AIreadme.md) to verify the Hub and the device.
