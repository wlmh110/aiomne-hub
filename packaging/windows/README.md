# AIOmne - Windows installer (desktop app + agent registration)

Per-user NSIS installer for the AIOmne desktop app that also installs and registers the
AIOmne agent as a hidden per-user scheduled task (`AIOmne-Agent`, runs at logon, restarts
on failure). No administrator rights are needed (`nsis.perMachine: false`).

```
dist-installer/AIOmne-Setup-0.1.0.exe         NSIS installer (single .exe)
  -> %LOCALAPPDATA%\Programs\AIOmne\          per-user install dir
       AIOmne.exe                             Electron tray app
       resources\app.asar                       desktop UI (dist/ packed)
       resources\agent\                         bundled agent + registration scripts
         agent.cjs                              esbuild single-file CJS bundle of @aiomne/agent
         codex-approvals\AIOmne.Codex.exe      process-local launcher for desktop approvals
         codex-approvals\bridge.cjs            the opt-in Codex approval bridge
         agent-config.json                      hub / room / token / mode / name / e2e / tags
         install-agent.ps1                      registers the scheduled task (run by NSIS at install)
         uninstall-agent.ps1                    removes it (run by NSIS at uninstall)
         start-agent.ps1                        task action; launches agent.cjs, logs to
                                                %LOCALAPPDATA%\AIOmne\logs\agent.log
         agent-runtime.json                     written by install-agent.ps1
```

## Files

| File | Purpose |
| --- | --- |
| `packaging/windows/build-installer.ps1` | **One command** build: desktop build -> icons -> agent stage/bundle -> electron-builder NSIS -> verification. |
| `packaging/windows/build-tauri-installer.ps1` | **One command** build of the Tauri MSI + NSIS installers (bundled agent + portable `node.exe`, MSI task registration, optional `-Sign`). See `apps/desktop-tauri/README.md`. |
| `packaging/windows/new-dev-cert.ps1` | Creates the self-signed dev code-signing cert in `Cert:\CurrentUser\My`, exports `dev-signing.pfx` + password file (both git-ignored). |
| `packaging/windows/agent/` | Registration scripts and a credential-free example configuration. |
| `packaging/windows/agent-defaults.cjs` | Stages and checks the default configuration for Electron and Tauri. |
| `packaging/windows/make-icon.cjs` | Generates the multi-size installer icon and PNG preview in `build-resources/`. |
| `packaging/windows/build-resources/aiomne-installer.nsh` | NSIS `customInstall` / `customUnInstall` hooks that run the agent scripts (resolved from the installed resources). |
| `apps/desktop/electron-builder.yml` | electron-builder config: NSIS target, per-user, `extraResources` agent, output `dist-installer/`, custom NSIS include. |
| `packaging/windows/stage/` | Generated agent staging dir consumed by `extraResources` (git-ignored). |

## Codex desktop approvals

Both Windows installers include the launcher and bridge under the agent directory.
For a development build, run the following from the repository root with Node.js,
the workspace dependencies and the .NET Framework 4.x C# compiler.

```powershell
node packaging/windows/build-codex-approvals.cjs
```

An optional agent directory argument replaces the default `packaging/windows/stage/agent`.

Installing the files or starting the agent leaves the normal Codex launch unchanged.
The WebUI action **连接桌面审批** selects the launcher for one desktop process.
Existing approvals stay with their original process. Finish current work and
exit Codex normally before connecting. Launching Codex normally after quitting
the linked desktop uses its original startup settings. See
[Desktop approvals](../../docs/AI-INTEGRATION.md#desktop-approvals-on-windows).

## Prerequisites

- Windows 10/11 x64.
- The .NET Framework 4.x compiler (`csc.exe`) on the build machine.
- Node.js 20+ on the build machine (and on target machines unless the bundled Electron
  fallback is used; see below).
- The workspace dependencies are already installed (`node_modules` with `electron-builder`
  26.18.0, `electron` 33 and `esbuild` at the repository root). This build does **not** run
  `npm install`.
- Windows SDK `signtool.exe` only for signed builds (expected at
  `C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe`; the script
  falls back to another installed Windows Kits version).
- First run downloads electron-builder's NSIS/7zip toolchain and reads the cached Electron
  33 zip (network required the first time; afterwards the cache is reused).

## Build

From the repository root:

```powershell
# unsigned installer
pwsh -NoProfile -File packaging/windows/build-installer.ps1

# self-signed installer (creates the dev cert on first use)
pwsh -NoProfile -File packaging/windows/build-installer.ps1 -Sign -EnsureDevCert

# re-sign with an existing dev cert / custom PFX
pwsh -NoProfile -File packaging/windows/build-installer.ps1 -Sign
pwsh -NoProfile -File packaging/windows/build-installer.ps1 -Sign -PfxPath C:\certs\my.pfx -PfxPasswordFile C:\certs\my.pfx.password.txt
```

The script prints the installer path, size, SHA-256, `Get-AuthenticodeSignature` result and
the agent payload file list. It does **not** run the installer (that would register the
scheduled task on the build machine).

### Check the staged configuration

Both build scripts read only `packaging/windows/agent/agent-config.example.json`.
They create `agent-config.json` in the payload with a local Hub, read-only mode and
empty credentials. A customized template or payload fails verification. Keep real
settings outside the checkout and staging directories. Never copy the whole source
directory into a package. After building, verify the corresponding payload.

```powershell
# Electron
node packaging/windows/agent-defaults.cjs verify packaging/windows/stage/agent
# Tauri
node packaging/windows/agent-defaults.cjs verify apps/desktop-tauri/agent-dist/agent
```

## Signing

Unsigned is the default. Self-signed development signing:

1. `packaging/windows/new-dev-cert.ps1` creates `CN=AIOmne Dev` in
   `Cert:\CurrentUser\My`, exports `packaging/windows/dev-signing.pfx`, its password in
   `packaging/windows/dev-signing.password.txt`, and the public `dev-signing.cer`.
2. `build-installer.ps1 -Sign` wires the PFX through electron-builder's standard environment
   variables: `CSC_LINK` (PFX path), `CSC_KEY_PASSWORD` (password) and `SIGNTOOL_PATH`
   (system signtool). electron-builder signs `AIOmne.exe` and the NSIS installer itself
   (RFC 3161 timestamp by default; if the timestamp server is unreachable the script retries
   once with `ELECTRON_BUILDER_OFFLINE=true`, which signs without a timestamp).
3. The Tauri installer build (`build-tauri-installer.ps1 -Sign`) reuses the same PFX and signs
   `aiomne-desktop.exe`, the MSI and the NSIS setup directly with `signtool.exe`
   (`/fd sha256`, RFC 3161 timestamp, offline fallback without a timestamp).
4. `Get-AuthenticodeSignature` reports the signature. A self-signed certificate shows
   `UnknownError`/`NotTrusted` until it is trusted; for local verification only:
   `Import-Certificate -FilePath packaging/windows/dev-signing.cer -CertStoreLocation Cert:\CurrentUser\Root`
   (CurrentUser only - do not add dev certificates to the LocalMachine root store).

The PFX, password and .cer are git-ignored. **A production release must replace them with a
CA-issued code-signing certificate** (e.g. an EV/OV cert exported as PFX, or a signing
service); the electron-builder config and the `CSC_LINK`/`CSC_KEY_PASSWORD` variables stay
the same.

## Installing with your hub/token

The installer registers the agent for the logged-on user only. Hub, room, token and mode
come from `agent-config.json`; the defaults are `ws://127.0.0.1:8787`, room `main`, mode
`plan`, empty token. Supply your settings in one of these ways (in order of precedence):

1. **`--config` switch (recommended):** prepare a JSON file and pass it to the installer:

   ```powershell
   # Put your completed JSON file in a private, user-only directory first.
   $cfg = Join-Path $env:USERPROFILE '.aiomne\agent-config.json'
   .\AIOmne-Setup-0.1.0.exe "--config=$cfg"
   ```

   Start from a copy of [the template](agent/agent-config.example.json) outside
   the checkout. Fill in the Hub address, room and token. Use the same E2E secret
   as the WebUI. Never publish this file alongside an installer.

2. **Environment variable:** `$env:AIOMNE_AGENT_CONFIG = 'C:\path\agent-config.json'`,
   then run the installer.
3. **Drop a file next to the installer:** `agent-config.json` in the same folder as
   `AIOmne-Setup-0.1.0.exe`.

> The `--config` value must be attached with `=` (`--config=<path>`); the space form
> `--config <path>` is not parsed by NSIS/StdUtils. The installer detects that form and
> shows a warning instead of silently ignoring it.
4. **Edit after install:** `%LOCALAPPDATA%\Programs\AIOmne\resources\agent\agent-config.json`,
   then (re-)register the task:

   ```powershell
   powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Programs\AIOmne\resources\agent\install-agent.ps1"
   ```

`install-agent.ps1` keeps the existing `~/.aiomne` identity, registers the task
and starts it even with no connection settings. Agent output goes to
`%LOCALAPPDATA%\AIOmne\logs\agent.log`. The desktop app (Start menu / desktop shortcut)
reads the agent status from its loopback control API; open the tray icon -> "Open AIOmne".

For first-time setup, open Settings and paste a connection code. The agent waits
locally until you configure a server and saves your settings in `~/.aiomne/agent.json`.
An empty installation template leaves those settings intact.

### Runtime requirements for the agent

The agent process needs a JavaScript runtime. `install-agent.ps1` (and `start-agent.ps1`)
pick the first available:

1. a portable `node.exe` bundled next to the agent scripts (`<agent dir>\node.exe`). The
   **Tauri installers ship it** (Node.js v22.18.0), so a machine with the Tauri MSI/NSIS
   install needs **no Node.js installed**;
2. a system `node.exe` with version 20 or newer (PATH or the usual install locations);
3. Electron-client installs only: `AIOmne.exe` next to `resources\app.asar` with
   `ELECTRON_RUN_AS_NODE=1` (Electron 33 embeds Node.js). This fallback is gated on the
   Electron layout because the Tauri binary embeds no Node.js.

This electron-builder installer does not bundle `node.exe`; Node-less machines should use the
Tauri installer instead (see `apps/desktop-tauri/README.md`).

No npm packages are installed on the target machine: `agent.cjs` is a single self-contained
bundle (only Node built-ins are external).

## Uninstall

Windows Settings -> Apps -> AIOmne -> Uninstall (or the Start menu uninstall shortcut).
The NSIS `customUnInstall` action runs `uninstall-agent.ps1` first: removes the
`AIOmne-Agent` scheduled task and stops any running agent. `~/.aiomne` (agent identity +
local control token) is kept; remove it manually (or run
`uninstall-agent.ps1 -PurgeData`) for a fully clean state.

## What is stubbed / development-only

- **Code signing** uses a self-signed dev certificate; Windows shows an untrusted publisher
  until the cert is trusted. Production needs a real CA certificate.
- **No hub is bundled** - the installer only configures/registers the agent. You need a
  reachable AIOmne hub and a room token.
- **No auto-update** - `electron-updater` is not wired up; ship a new installer (it upgrades
  in place, re-registering the agent) instead.
- **No code-signing of the agent bundle separately** - it ships inside the signed app
  resources and is started by the signed installer's task.
- The installer is **not executed by the build script** (it would register a task on the
  build machine); the NSIS script compile and the payload layout are verified instead.
