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

Send within 10 s of opening the socket:

```jsonc
// UI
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
| `pty.<id>` | `{ data: base64 }` chunks, then `{ exit: number }` | created by `pty.create` |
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

## 5. HTTP API

All `/api/v1/*` endpoints need `Authorization: Bearer <token>`.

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
| POST | `/connection-code` | `{}` → `{ ok: true, code }` for the authenticated Hub connection, native clients only |
| POST | `/config` | saves locally and connects when configured → `{ ok, config, reconnecting }` |
| POST | `/mode` | `{ mode: "plan"\|"edit"\|"bypass" }` → `{ ok, mode }` |
| GET | `/metrics` | `{ ok, metrics: MetricsSample }` |

The desktop requests a code only on an explicit copy action. The local endpoint
requires the per-machine token, rejects requests with an Origin header, and sends
`Cache-Control: no-store`. It returns 409 before the Hub accepts the connection
or while it reconnects. The code contains reusable credentials including the
end-to-end key when enabled. Never log it, include it in status or transmit it
through a remote Hub operation. TLS uses the `aiomne://` scheme. Plain WebSocket
connections retain `ws://`. Both preserve the room, port and proxy path.

Errors are `{ ok: false, code, error }`. Mode changes are **local-only** by
design: a remote UI can read `mode` from `AgentInfo` but cannot raise it.

## 7. End-to-end encryption (on by default)

Installers enable E2E by default: the agent generates a per-fleet secret
(~/.aiomne/e2e-secret.txt) and the hub only ever sees ciphertext. Routing
headers (type/id/to/op/topic/seq) stay plaintext because the hub needs them.
- Key: `PBKDF2-SHA256(secret, salt="fleetkit.e2e.v1", 200000)` → AES-256-GCM.
- Encrypted fields: `cmd.args`, `result.data`, `sub.args`, `event.data`.
- Envelope: `{ "enc": { "v": 1, "iv": "<b64>", "ct": "<b64>" } }` (12-byte IV).
- Hub-local ops (`to: "hub"`), `hello`, `peers`, `sub_ok`, `gap`, `ping/pong`
  are never encrypted.
- An agent started with `--e2e` advertises `caps.e2e = 1` and **refuses**
  unencrypted payloads (`BAD_REQUEST`). Clients must then pass the secret too.

Enable it:

```bash
# agent
aiomne-agent --hub wss://hub.example.com --token <room> --e2e <e2e-secret> --mode edit
# or persist it: put "e2e": "<e2e-secret>" in ~/.aiomne/agent.json
# UI: fill the "E2E secret" field on the login screen (stored with the other creds)
```

The secret never goes to the hub; mixed fleets keep working because an agent
without `--e2e` simply rejects sealed payloads and keeps speaking plaintext.
TLS is still recommended (it hides metadata like who talks to whom).

## 8. Writing another UI

```ts
import { FleetClient } from '@aiomne/client';

const c = new FleetClient({
  url: 'ws://127.0.0.1:8787', room: 'main', token: 'secret',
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
