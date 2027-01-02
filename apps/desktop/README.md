# @aiomne/desktop — AIOmne desktop client

Per-machine Electron tray client for a self-hosted AIOmne deployment. It is a
thin, local dashboard on top of the **agent's loopback control API**
(`docs/PROTOCOL.md` §6); the agent keeps talking to the hub whether this window
is open or not.

- Electron 33, TypeScript, ESM main process, **no runtime dependencies** beyond
  Electron itself (no frameworks, no UI libraries, no tray-helper packages).
- Renderer is loaded from disk (`loadFile`) — the shell works with no network
  and no hub.
- The renderer is sandboxed (`sandbox: true`, `contextIsolation: true`,
  `nodeIntegration: false`) and only sees the narrow `window.aiomne` bridge
  from `src/preload.ts`.
- The token file is never exposed to the renderer; all loopback HTTP happens in
  the main process.

## Files

| path | purpose |
|---|---|
| `src/main.ts` | app lifecycle, single-instance lock, 900x640 window, tray menu, hide-to-tray, autostart, IPC handlers, 3s agent status poll |
| `src/preload.ts` | `contextBridge` API: `getState/getStatus/getConfig/saveConfig/setMode/getMetrics/getLogs/setPause/restart/setAutostart/getAutostart/onState` (no Node access in the renderer) |
| `src/agentClient.ts` | reads `~/.aiomne/local-token.json` (`{port, token}`), loopback HTTP client with `x-aiomne-token`; missing token file => explicit "agent not installed / not running" state |
| `src/shared.ts` | local copies of the protocol/API types + API surface (the protocol package ships TS sources, so the desktop app stays self-contained) |
| `src/renderer/` | framework-free dark UI: Overview (live CPU/mem sparklines polled every 2s), Settings (hub URL, write-only token, room, name, tags, plan/edit/bypass with confirmation, autostart, pause), Logs (last 100 client events) |
| `build.cjs` | build: generates the 16x16 tray PNG with `zlib` + a hand-rolled CRC32, copies renderer assets, runs `tsc`, verifies `dist/`, prints electron-builder instructions |
| `scripts/build.cjs` | convenience wrapper for `node apps/desktop/scripts/build.cjs` |
| `scripts/start.cjs` | cross-platform `npm start` launcher (strips a globally exported `ELECTRON_RUN_AS_NODE`) |
| `scripts/mock-agent.cjs` | dev-only mock of the loopback control API (for UI work when the real agent is not running) |

Build output (`dist/`, git-ignored):

```
dist/main.js  dist/preload.js  dist/shared.js  dist/agentClient.js
dist/tray.png  dist/trayTemplate.png  dist/trayTemplate@2x.png
dist/renderer/{index.html,renderer.js,style.css}
```

## Build / run

From the repository root:

```powershell
npx tsc -p apps/desktop/tsconfig.json --noEmit   # typecheck only
node apps/desktop/build.cjs                      # or: node apps/desktop/scripts/build.cjs
npx electron apps/desktop
```

or as an npm workspace:

```powershell
npm run build -w @aiomne/desktop
npm start -w @aiomne/desktop
npm run start:only -w @aiomne/desktop -- --tray
```

> This host exports `ELECTRON_RUN_AS_NODE=1` globally, which makes `electron` run
> as plain Node. Clear it for manual launches: `Remove-Item Env:ELECTRON_RUN_AS_NODE`
> (the `npm start` launcher above does this automatically).

## Local agent control API (contract)

`docs/PROTOCOL.md` §6. Token file `~/.aiomne/local-token.json`
(`{ "port": 8791, "token": "…" }`, 0600, created on the agent's first start);
every request sends `x-aiomne-token`.

| method | path | used for |
|---|---|---|
| GET | `/status` | Overview connection state + tray status label |
| GET | `/config` | Settings form (hub, room, name, tags, mode; token masked) |
| POST | `/connection-code` | Create a single-use computer invitation and copy it from the native process. |
| POST | `/devices` | Invite a browser, list devices, change browser permissions or revoke access. |
| POST | `/config` | Save manual settings or redeem a single-use computer invitation. |
| POST | `/mode` | plan / edit / bypass (local-only change) |
| GET | `/metrics` | one `MetricsSample`; renderer polls every 2s |

The current agent build wraps responses in `{ ok: true, ...payload }`
(`/config` -> `{ok,config}`, `/metrics` -> `{ok,metrics}`, `/status` -> top-level
fields); `src/agentClient.ts` accepts both that envelope and the bare payloads
documented in the protocol so either agent build works.

Start the real agent from the repo root with `npm run dev:agent`. If it is not
running, the Overview shows a "Local agent not running" banner with the exact
token-file path and startup hint; the shell still opens and logs are available.

## Pair a browser

On the administrator computer, enter the Hub address, token and room in **Settings**.
Enable end-to-end encryption under **Device pairing** if the room has no key yet.
To pair a browser, open **Device pairing** on an administrator computer,
choose permissions (read-only by default), and select **Create invitation**.
The WebUI address defaults to the server origin. Enter the exact trusted WebUI
address if it runs on a different host or under a path such as `/app/`.

Scan the QR code on your own trusted device or copy the link. It works once
within ten minutes. The paired browser keeps its own keys. Each computer still
enforces its local permissions. Use this tab to change access, revoke a device
or cancel an unused invitation. Revoking a device also ends its conversation
shares. Hiding the QR code only removes it from view.
To share a single conversation with another person, open that conversation in WebUI.

## Invite another computer

Update the Hub and both desktop clients. On the administrator computer, connect
to the Hub with end-to-end encryption enabled, then select **Settings → Current
server → Copy one-time invitation**. The code works once within ten minutes.
It carries a one-time secret in the `token` parameter. It contains neither the
administrator token nor the room key. Older reusable connection codes are rejected.

On the new computer, paste the invitation in **Settings**. If a server is already
configured, open **Manage server** first. Check the hostname before accepting.
This replaces the current connection. The computer receives its own credentials
and starts in read-only mode. Paired browsers can already view local files and chats.
Change permissions on the invited computer itself.

Only an administrator computer can create invitations, pair browsers or revoke
access. Under **Device pairing**, select the computer or pending invitation
and choose **Revoke**. An upgrade cannot invalidate administrator credentials
copied before the upgrade. Rotate those credentials if they may have been shared.

## Display language

**Settings → Language** follows the system display language by default. Choose
简体中文, 繁體中文 or English for a local override. Other system languages use
English. The window and tray update together without reconnecting the Agent.
The desktop clients and macOS menu helper share `~/.aiomne/language.txt`.
Session content and diagnostic logs retain their original wording.

## Tray / window behaviour

- Tray menu: **Open AIOmne**, **Status: connected | connecting | offline**
  (+ `paused`), **Pause reporting** (checkbox), **Quit**.
- Closing the window hides it to the tray (the app stays alive; verified by
  hiding and re-showing the window); **Quit** is the only exit from the tray.
- A manual launch opens the main window, including when another instance is already running.
  Pass `--tray` to launch in the background and leave any existing instance undisturbed.
  When tray creation fails the app opens a window so it remains reachable.
- Click the tray icon on Windows to show the window. On macOS click the ring
  in the menu bar and choose **Open AIOmne**. The macOS icon follows the system appearance.
- Enabling autostart in Settings registers a background launch on Windows and
  in a packaged macOS app. A macOS source Agent provides a lightweight
  [menu bar helper](../../packaging/macos/README.md). To use the full Electron
  client instead, start that Agent with `AIOMNE_TRAY=0` and run
  `electron /path/to/apps/desktop --tray` in the logged-in user's graphical session.
- Run `npm run test:tray -w @aiomne/desktop` for isolated startup and menu tests
  with simulated Electron APIs.

## Packaging hooks

`electron-builder` is intentionally **not** a dependency yet. `build.cjs`
detects whether it is installed and, when absent, prints the exact command and
suggested `build` block:

```
npx electron-builder --win nsis -c.directories.app=apps/desktop
```

## Known gaps / honest notes

- **Pause reporting is client-side only.** The local control API has no pause
  endpoint, so the toggle stops this app's polling (and metrics) but does not
  change what the agent streams to the hub. The UI says so.
- **Logs are a 100-entry ring of desktop/IPC events**, not agent logs: the
  current local API has no log-buffer endpoint and `/status` returns no log
  lines. Agent-side log streaming would need a contract extension.
- **`restart()` relaunches the desktop app**, not the agent: the contract has no
  agent restart endpoint. Saving config already makes the agent reconnect.
- Fleet-wide host view remains the web UI's job; this client is the per-machine
  view and only stores the hub URL/room/token it hands to the agent.
- Autostart in unpacked dev mode points at `electron.exe` + the app directory
  (visible as such in Settings); it is not a real installer entry until packaged.
