# AIOmne desktop — Tauri shell

Same renderer as the Electron client, built as a **~3 MB** native binary that
uses the system WebView2 instead of bundling Chromium. This is the small
alternative to `apps/desktop` (Electron, ~77 MB installer).

## Built artifacts (Windows x64, v0.1.0, `-Sign` build)

| artifact | size | signature |
|---|---|---|
| `src-tauri/target/release/aiomne-desktop.exe` | 3.15 MiB | `CN=AIOmne Dev` (self-signed dev cert) |
| `.../bundle/nsis/AIOmne_0.1.0_x64-setup.exe` | 24.46 MiB | `CN=AIOmne Dev` (self-signed dev cert) |
| `.../bundle/msi/AIOmne_0.1.0_x64_en-US.msi` | 35.57 MiB | `CN=AIOmne Dev` (self-signed dev cert) |

The installers grew from ~3.5/4.4 MiB to ~24/36 MiB because the agent payload now
carries a portable `node.exe` (Node.js v22.18.0, ~81 MiB uncompressed), so the
machine running the scheduled task needs **no Node.js installation**. The app
binary itself is still ~3 MB (WebView2 is a system component).

`Get-AuthenticodeSignature` reports `UnknownError` for all three because the
self-signed root is not trusted; import `packaging/windows/dev-signing.cer` into
`Cert:\CurrentUser\Root` to make it `Valid` on this machine only. The exe copies
*inside* the installer payloads are not Authenticode-signed: Tauri rewrites the
app exe's bundle-type resource while packaging (msi/nsis), so the standalone exe
is signed after bundling and the embedded copies are the bundler-patched,
unsigned app binaries. Use Tauri's `bundle.windows.certificateThumbprint` /
`signCommand` if you need the exe signed before it is packed.

## Build

```powershell
# once: Visual Studio Build Tools (Desktop development with C++) + rustup
rustup default stable-x86_64-pc-windows-msvc
# one command: node payload + tauri build + MSI table verification + NSIS payload check
powershell -File packaging\windows\build-tauri-installer.ps1
# signed build (dev cert from packaging\windows\dev-signing.pfx)
powershell -File packaging\windows\build-tauri-installer.ps1 -Sign
```

The build script (also see `src-tauri/wix/aiomne.wxs`):

1. stages the agent (`scripts\build-agent.cjs`): esbuild bundle + registration
   scripts + portable `node.exe` (downloaded once from nodejs.org, SHA-256
   verified against the release `SHASUMS256.txt`, cached under
   `%LOCALAPPDATA%\aiomne\node-portable`; override with `AIOMNE_NODE_PORTABLE_CACHE` or point
   `AIOMNE_NODE_EXE` at an extracted `node.exe` for offline builds),
2. smoke-tests the payload **with the staged `node.exe`**: `--help`, config
   JSON, PowerShell syntax, a launch that must report `pty backend: conpty`, and
   `install-agent.ps1 -DryRun` which must resolve the bundled runtime,
3. runs `tauri build` (MSVC) — the payload is installed as `<install>\agent`,
4. with `-Sign`: signtool signs the exe, the MSI and the NSIS setup
   (`/fd sha256`, RFC 3161 timestamp; offline builds fall back to no timestamp),
5. verifies size/SHA-256/Authenticode and reads the MSI back with the
   WindowsInstaller COM API (CustomAction + InstallExecuteSequence + File tables),
6. proves with 7-Zip that the NSIS setup contains the agent files.
It never runs the installers (that would register the AIOmne-Agent task).

A plain `tauri build` from `apps/desktop-tauri` also works: `build.beforeBuildCommand`
runs `node scripts/build-agent.cjs` automatically. `scripts\build.ps1 -Release`
remains the minimal toolchain-check wrapper around `tauri build`.

## Tray + window behaviour (Electron parity)

To access WebUI, use [Device pairing](../desktop/README.md#pair-a-browser).
After enabling end-to-end encryption on the administrator computer, use
**Settings → Current server → Copy one-time invitation** to configure another
trusted desktop client. The Windows app requests the invitation through the authenticated local API and writes it directly
to the clipboard. It requests exclusion from Windows clipboard history and cloud
sync. Other clipboard managers may still retain it. Each invitation works once
within ten minutes and contains neither the administrator token nor the room key.
See [Invite another computer](../desktop/README.md#invite-another-computer).

The window and tray follow the Windows display language. Use **Settings → Language**
to select English, 简体中文 or 繁體中文, or restore the system setting. The preference
is stored independently of the Agent in `~/.aiomne/language.txt`.

Tauri embeds the shared renderer scripts, styles and translation catalogue directly
from `apps/desktop/src/renderer`. Its own HTML loads the Tauri bridge before the
renderer and uses the CSP configured in `tauri.conf.json`.

- Windows desktop installations register `--tray` for the current user's sign-in.
  A manual launch opens the management window even when the icon is already running.
  A second background launch leaves the existing window alone.
- Left click opens the window. Right click shows **打开 AIOmne** and
  **退出托盘（保留后台连接）**. The latter exits the UI and leaves the Agent online.
  Pin the icon from the Windows taskbar overflow menu if Windows hides it.
- The window close button only **hides** the window (`WindowEvent::CloseRequested`
  -> `api.prevent_close()` + `window.hide()`). The process keeps running in the
  tray. If the icon cannot be created, the window opens normally and can be closed.
- Startup/tray/close events are appended to
  `%LOCALAPPDATA%\AIOmne\logs\tauri-desktop.log` and also printed to stderr
  (the release binary is a GUI-subsystem executable, so stderr is only visible
  when the parent passes redirected handles, e.g.
  `Start-Process ... -RedirectStandardError`).

## Bundled agent payload + scheduled task

Both installers carry the same per-user agent:

- `agent\node.exe` — portable Node.js v22.18.0 runtime (win-x64). This is what
  makes the Tauri install self-contained: the Tauri binary embeds no Node.js.
- `agent\agent.cjs` — esbuild single-file CJS bundle of `packages/agent`
  (`scripts\build-agent.cjs`, `@homebridge/node-pty-prebuilt-multiarch` and
  `systeminformation` kept external and copied as real `node_modules` packages so
  the native ConPTY addon loads; the bundle rewrites `import.meta.url` to
  `__filename` so `pty.ts`'s `createRequire` keeps working in CJS).
- `agent\agent-config.json`, `install-agent.ps1`, `uninstall-agent.ps1`,
  `start-agent.ps1`, `README.txt` — reused verbatim from
  `packaging/windows/agent/`.

Task registration reaches both installer formats:

- **NSIS**: `src-tauri/nsis/hooks.nsh` (`bundle.windows.nsis.installerHooks`)
  runs `install-agent.ps1` at install time (`NSIS_HOOK_POSTINSTALL`, via
  `nsExec::ExecToLog`) and `uninstall-agent.ps1` at uninstall time
  (`NSIS_HOOK_PREUNINSTALL`). Best effort, never aborts the installer.
- **MSI**: `src-tauri/wix/aiomne.wxs` (`bundle.windows.wix.fragmentPaths` +
  `componentRefs`) adds deferred, impersonated `WixQuietExec` custom actions
  with `Return="ignore"`: `AIOmneRegisterAgent` right after `InstallFiles`
  (sequence 4002) and `AIOmneUnregisterAgent` before `RemoveFiles` (3499).
  The agent files themselves are normal MSI components under
  `INSTALLDIR\agent`, generated by Tauri from `bundle.resources`; the fragment's
  `AIOmneAgentRegistration` component anchors the WiX fragment section so the
  custom actions are actually linked (WiX drops unreferenced fragments).

`install-agent.ps1` runtime resolution (same script the Electron installer uses):

1. `<agent dir>\node.exe` (bundled by the Tauri installers) — preferred,
2. a system Node.js 20+ (PATH or the usual install locations),
3. Electron-client installs only: `AIOmne.exe` + `resources\app.asar` with
   `ELECTRON_RUN_AS_NODE=1`.
A Tauri install where `node.exe` is missing and no system Node exists fails with
a clear error instead of registering a task that cannot start.

Install-time agent config override (NSIS setup, per-user, no admin), in order of
precedence:

1. `AIOmne_0.1.0_x64-setup.exe --config=<path to agent-config.json>`
2. environment variable `AIOMNE_AGENT_CONFIG=<path>`
3. `agent-config.json` next to the setup `.exe`
4. the bundled default (`<install>\agent\agent-config.json`:
   `ws://127.0.0.1:8787`, room `main`, mode `plan`, empty token)

The MSI uses the bundled default config. Both installers start the local agent
even without a room token. Open Settings and paste a connection code when ready.
An empty installer template preserves existing settings in `~/.aiomne/agent.json`.
Use NSIS to provision a connection at install time.

## How it works

- `renderer/` is a copy of `apps/desktop/src/renderer` plus
  **`tauri-bridge.js`**, which implements the same `window.aiomne` API the
  Electron preload exposes — the UI code itself is unchanged.
- Every bridge call funnels into `src-tauri/src/main.rs` commands
  (`agent_get`, `agent_post`, `set_autostart`, `get_autostart`, `app_restart`),
  which talk to the local agent's control API on `127.0.0.1:8791` using the token
  from `~/.aiomne/local-token.json`. Nothing is exposed to the network.
- Autostart uses the per-user `HKCU\...\Run` key (equivalent to Electron's login
  item); the background agent itself autostarts through the scheduled task.

## Gotchas learned while wiring it up

1. **CSP**: do not put a `Content-Security-Policy` `<meta>` tag in `index.html`.
   Tauri injects its own IPC bridge and needs to amend the policy; a hard-coded
   meta tag blocks `window.__TAURI__` and every `invoke()` call hangs. Set
   `app.security.csp` in `tauri.conf.json` instead (Tauri appends `ipc:` etc.).
2. **Metrics unwrapping**: the agent returns `{ok, metrics}`; the renderer wants
   `{ok, sample}` (the Electron main process unwrapped it). `tauri-bridge.js`
   does that mapping — keep it in sync if the renderer changes.
3. `withGlobalTauri: true` is required for `window.__TAURI__.core.invoke`.
4. `target/` builds are large (Rust debug/release), but the bundle itself is
   tiny because WebView2 is a system component (`embedBootstrapper` covers
   machines without it).
5. **Resources**: `bundle.resources` maps the staged `../agent-dist/agent/` tree
   to `agent/`, which on Windows lands in `$INSTDIR\agent` (Tauri's Windows
   resource directory is the app directory). Never use a `**/*` glob for this
   payload: globs flatten the destination and would break the nested
   `node_modules` requires.
6. **Agent bundle**: `packages/agent/src/pty.ts` loads node-pty through
   `createRequire(import.meta.url)`; a CJS esbuild bundle must define
   `import.meta.url` (see `scripts/build-agent.cjs`) or the agent silently falls
   back to the piped-shell backend. `build-tauri-installer.ps1` fails the build
   unless the staged agent reports `pty backend: conpty`.
7. **WiX fragments are only linked when referenced**: a fragment containing just
   `<CustomAction>` + `<InstallExecuteSequence>` compiles but `light.exe` drops
   it silently. `aiomne.wxs` therefore defines the
   `AIOmneAgentRegistration` component and references it from
   `bundle.windows.wix.componentRefs`; the whole fragment section (custom
   actions included) is then linked.
8. **Exe is patched during packaging**: Tauri logs `Patching ... with bundle type
   information: msi/nsis` and rewrites the app exe before packing it, so sign
   the exe only after the bundle step (the `-Sign` build does).
