# AIOmne agent package (staged into the installer payload)

The installers stage selected files from this folder with the esbuild bundle `agent.cjs`.
`packaging/windows/build-installer.ps1` stages it for the Electron installer
(`<install>\resources\agent\`) and `apps/desktop-tauri/scripts/build-agent.cjs` stages it for
the Tauri MSI/NSIS installers (`<install>\agent\`). The Tauri payload additionally contains a
portable `node.exe` (Node.js v22.18.0) so the target machine needs no Node.js installation.

Keep `agent-config.example.json` unchanged. Both builds use `../agent-defaults.cjs`
to turn it into a credential-free `agent-config.json` for the installed application.
Open AIOmne after installation and paste a connection code in Settings.
The local control API starts even with no connection settings. On subsequent
starts the agent reads the settings saved by the desktop app in `~/.aiomne/agent.json`.
An empty template leaves the existing profile and encryption secret untouched.

For unattended setup, pass an optional private configuration file outside
the checkout. Registration imports a non-empty token and its settings into
the user profile once, keeping the existing device ID. Run registration
scripts from the installed application only.
The `-DryRun` check leaves the config, E2E secret and scheduled task untouched.

Installed files

| File | Purpose |
| --- | --- |
| `install-agent.ps1` | Validates `agent-config.json`, resolves the runtime (bundled `node.exe` -> system Node.js 20+ -> Electron-client fallback), writes `agent-runtime.json` and registers (or updates) the per-user scheduled task `AIOmne-Agent`. Invoked by the NSIS post-install hook and the MSI WixQuietExec custom action; safe to re-run by hand. Supports `-Config`, `-InstallDir`, `-TaskName`, `-DryRun`. |
| `agent-lifecycle.ps1` | Stops the task and any remaining agent from this installation. Verifies local API ownership and reports the hub connection separately. |
| `uninstall-agent.ps1` | Removes the scheduled task and stops a running agent. Invoked by the NSIS pre-uninstall hook and the MSI uninstall custom action. `-PurgeData` also deletes `%USERPROFILE%\.aiomne`. |
| `start-agent.ps1` | The scheduled task reads `agent-runtime.json`, runs `agent.cjs` with no configuration overrides and logs to `%LOCALAPPDATA%\AIOmne\logs\agent.log`. Falls back to the bundled `node.exe` if the runtime file is missing. |
| `agent-config.json` | Optional installation settings in JSON. Supply `hub` (ws:// or wss://), `room`, `token` (required for Hub connections), `mode` (`plan`, `edit` or `bypass`), `name` (empty = computer name), `e2e` (optional end-to-end secret) and `tags` (array of strings). |
| `README.txt` | Same information for the end user, installed next to these files. |

`agent-runtime.json` is generated at install time, not shipped.

Two nested PowerShell scripts run with Windows PowerShell 5.1 (the NSIS installer invokes
`%WINDIR%\System32\WindowsPowerShell\v1.0\powershell.exe -ExecutionPolicy Bypass`), so keep
the files ASCII-only and 5.1-compatible.
