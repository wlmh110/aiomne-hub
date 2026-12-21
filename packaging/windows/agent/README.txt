AIOmne agent resources
=======================

This folder is installed by AIOmne-Setup-<version>.exe as
  <install>\resources\agent
and is managed by the per-user scheduled task "AIOmne-Agent". No admin rights are
needed; the task runs as the current user at logon.

Files
-----
agent.cjs           Single-file CommonJS bundle of @aiomne/agent (esbuild). Runs on the
                    bundled portable Node.js runtime (node.exe, Tauri installer) or on a
                    system Node.js 20+; Electron-client installs may use the bundled
                    Electron runtime (AIOmne.exe with ELECTRON_RUN_AS_NODE=1).
node.exe            Portable Node.js v22.18.0 runtime shipped by the Tauri installer. When
                    present, the agent uses it and the computer does NOT need Node.js
                    installed. (The Electron installer does not ship it.)
agent-config.json   Optional settings imported when registering the task.
agent-runtime.json  Runtime chosen at install time (written by install-agent.ps1).
start-agent.ps1     Launched by the scheduled task. Reads agent-runtime.json,
                    starts agent.cjs and logs to %LOCALAPPDATA%\AIOmne\logs\agent.log.
install-agent.ps1   (Re-)registers the per-user scheduled task.
agent-lifecycle.ps1 Stops previous agents and checks local API readiness.
uninstall-agent.ps1 Removes the scheduled task and stops the agent (-PurgeData also
                    deletes %USERPROFILE%\.aiomne).

Connect after installation
--------------------------
Open AIOmne from the system tray, open Settings and paste your connection code.
The local agent starts without a code and waits for setup. On subsequent starts
it uses %USERPROFILE%\.aiomne\agent.json, including changes made in Settings.
An empty installer template keeps any previous connection.

Optional unattended setup
-------------------------
1. Edit agent-config.json in this folder.
2. Re-register and start the task:
     powershell -ExecutionPolicy Bypass -File install-agent.ps1
   This stops the previous agent and verifies that the new agent owns the
   local control API. The hub connection can take longer.
3. Check the result in %LOCALAPPDATA%\AIOmne\logs\agent.log and in the desktop app
   (tray -> Open AIOmne).

Alternatively, reinstall and point the installer at a config file:
     AIOmne-Setup-<version>.exe --config="C:\path\to\agent-config.json"

Uninstall
---------
The AIOmne uninstaller removes the task first and then the files. To remove the agent
without uninstalling the app:
     powershell -ExecutionPolicy Bypass -File uninstall-agent.ps1
