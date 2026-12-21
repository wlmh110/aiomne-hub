# AIOmne agent package (staged into the installer payload)

The installers stage selected files from this folder with the esbuild bundle `agent.cjs`.
`packaging/windows/build-installer.ps1` stages it for the Electron installer
(`<install>\resources\agent\`) and `apps/desktop-tauri/scripts/build-agent.cjs` stages it for
the Tauri MSI/NSIS installers (`<install>\agent\`). The Tauri payload additionally contains a
portable `node.exe` (Node.js v22.18.0) so the target machine needs no Node.js installation.

Keep `agent-config.example.json` unchanged. Both builds use `../agent-defaults.cjs`
to turn it into a credential-free `agent-config.json` for the installed application.
Configure an individual machine at installation time using a private file outside
the checkout. Run registration scripts from the installed application only.
The `-DryRun` check leaves the config, E2E secret and scheduled task untouched.

Installed files

| File | Purpose |
| --- | --- |
| `install-agent.ps1` | Validates `agent-config.json`, resolves the runtime (bundled `node.exe` -> system Node.js 20+ -> Electron-client fallback), writes `agent-runtime.json` and registers (or updates) the per-user scheduled task `AIOmne-Agent`. Invoked by the NSIS post-install hook and the MSI WixQuietExec custom action; safe to re-run by hand. Supports `-Config`, `-InstallDir`, `-TaskName`, `-DryRun`. |
| `agent-lifecycle.ps1` | Stops the task and any remaining agent from this installation. Verifies local API ownership and reports the hub connection separately. |
| `uninstall-agent.ps1` | Removes the scheduled task and stops a running agent. Invoked by the NSIS pre-uninstall hook and the MSI uninstall custom action. `-PurgeData` also deletes `%USERPROFILE%\.aiomne`. |
| `start-agent.ps1` | Action of the scheduled task: reads `agent-config.json` + `agent-runtime.json`, launches `agent.cjs` with `--hub/--token/--room/--mode/--name/--e2e/--tags`, tees output to `%LOCALAPPDATA%\AIOmne\logs\agent.log`. Falls back to the bundled `node.exe` if the runtime file is missing. |
| `agent-config.json` | Valid JSON only (comments are not allowed). Fields: `hub` (ws:// or wss://), `room`, `token` (required to connect; empty registers the task but does not start it), `mode` (`plan`, `edit` or `bypass`), `name` (empty = computer name), `e2e` (optional end-to-end secret), `tags` (array of strings). |
| `README.txt` | Same information for the end user, installed next to these files. |

`agent-runtime.json` is generated at install time, not shipped.

Two nested PowerShell scripts run with Windows PowerShell 5.1 (the NSIS installer invokes
`%WINDIR%\System32\WindowsPowerShell\v1.0\powershell.exe -ExecutionPolicy Bypass`), so keep
the files ASCII-only and 5.1-compatible.
