; AIOmne Tauri NSIS custom actions.
;
; Referenced from tauri.conf.json:
;   bundle > windows > nsis > installerHooks = "nsis/hooks.nsh"
;
; Tauri 2.x inserts the hooks below into its generated installer.nsi:
;   NSIS_HOOK_POSTINSTALL   -> right after the app files are written (Section Install)
;   NSIS_HOOK_PREUNINSTALL  -> before the uninstaller deletes the install directory
;
; The agent payload is bundled as the Tauri resource "agent/", so at install time it
; lives in $INSTDIR\agent (on Windows Tauri's resource directory is the app directory).
;
;   customInstall    -> install-agent.ps1   registers the per-user scheduled task AIOmne-Agent
;   customUnInstall  -> uninstall-agent.ps1 removes it again
;
; Both actions are best effort: a registration failure never aborts the install or the
; uninstall (the desktop app still works, and the scripts can be re-run by hand from
; $INSTDIR\agent).
;
; Hub/room/token/mode come from the bundled agent\agent-config.json. The user can
; override that file at install time, in order of precedence:
;   1. AIOmne_<version>_x64-setup.exe --config=<path to agent-config.json>
;   2. environment variable AIOMNE_AGENT_CONFIG=<path>
;   3. agent-config.json dropped next to the installer .exe
;   4. the bundled default (<install>\agent\agent-config.json: ws://127.0.0.1:8787,
;      room main, mode plan, empty token)
;
; install-agent.ps1 normalizes the chosen config and writes the effective values back to
; <install>\agent\agent-config.json, then registers + (when a token is set) starts the task.
; Use the '=' form for --config; "--config <path>" (space separated) is not parsed by NSIS
; and only produces a log line.
;
; ASCII only: NSIS does not care about the code page, but the PowerShell scripts this file
; invokes are parsed by Windows PowerShell 5.1.

!ifndef AIOMNE_INSTALLER_NSH
!define AIOMNE_INSTALLER_NSH

!define AIOMNE_AGENT_DIR "$INSTDIR\agent"
!define AIOMNE_POWERSHELL "$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"

; Resolve the effective config path into $R1 ("" = bundled default).
; Sets $R3 to "1" when a bare "--config" (no '=') was passed, so the caller can log a hint.
; Clobbers $R1, $R2, $R3.
!macro aiomneResolveAgentConfig
  StrCpy $R1 ""
  StrCpy $R3 "0"
  ClearErrors
  ${GetOptions} $CMDLINE "--config=" $R1
  ${If} ${Errors}
    StrCpy $R1 ""
    ; Bare "--config <path>" cannot be parsed by NSIS' command line scanner; detect it
    ; only to log the '=' form hint.
    ${GetParameters} $R2
    ${StrLoc} $R3 $R2 "--config" ">"
    ${If} $R3 == "0"
      StrCpy $R3 ""
    ${EndIf}
    ${If} $R3 != ""
      StrCpy $R3 "1"
    ${Else}
      StrCpy $R3 "0"
    ${EndIf}
  ${EndIf}
  ${If} $R1 == ""
    ClearErrors
    ReadEnvStr $R1 "AIOMNE_AGENT_CONFIG"
  ${EndIf}
  ${If} $R1 == ""
  ${AndIf} ${FileExists} "$EXEDIR\agent-config.json"
    StrCpy $R1 "$EXEDIR\agent-config.json"
  ${EndIf}
!macroend

; Register the per-user scheduled task "AIOmne-Agent" (best effort, never aborts).
!macro aiomneRegisterAgent
  Push $R0
  Push $R1
  Push $R2
  Push $R3

  !insertmacro aiomneResolveAgentConfig
  ${If} $R3 == "1"
    DetailPrint "AIOmne: --config needs the '=' form (--config=<path to agent-config.json>)"
  ${EndIf}
  ${If} $R1 == ""
    StrCpy $R1 "${AIOMNE_AGENT_DIR}\agent-config.json"
    DetailPrint "AIOmne: using the bundled default agent config"
  ${Else}
    DetailPrint "AIOmne: agent config override: $R1"
    ${IfNot} ${FileExists} "$R1"
      DetailPrint "AIOmne: WARNING agent config '$R1' not found; install-agent.ps1 will report the error"
    ${EndIf}
  ${EndIf}

  ${If} ${FileExists} "${AIOMNE_AGENT_DIR}\install-agent.ps1"
    DetailPrint "AIOmne: registering the per-user scheduled task 'AIOmne-Agent'..."
    ; -InstallDir is explicit: install-agent.ps1 otherwise assumes the Electron layout
    ; (<install>\resources\agent) and would derive the wrong installation root.
    nsExec::ExecToLog `"${AIOMNE_POWERSHELL}" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${AIOMNE_AGENT_DIR}\install-agent.ps1" -Config "$R1" -InstallDir "$INSTDIR"`
    Pop $R0
    ${If} $R0 == "0"
      DetailPrint "AIOmne: agent scheduled task registered"
    ${Else}
      DetailPrint "AIOmne: agent registration exited with code $R0 (install continues)"
    ${EndIf}
  ${Else}
    DetailPrint "AIOmne: WARNING agent resources missing at ${AIOMNE_AGENT_DIR}"
  ${EndIf}

  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

; Remove the scheduled task "AIOmne-Agent" and stop any running agent (best effort).
!macro aiomneUnregisterAgent
  Push $R0
  ${If} ${FileExists} "${AIOMNE_AGENT_DIR}\uninstall-agent.ps1"
    DetailPrint "AIOmne: removing the per-user scheduled task 'AIOmne-Agent'..."
    nsExec::ExecToLog `"${AIOMNE_POWERSHELL}" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${AIOMNE_AGENT_DIR}\uninstall-agent.ps1"`
    Pop $R0
    DetailPrint "AIOmne: agent uninstall exited with code $R0"
  ${Else}
    DetailPrint "AIOmne: agent uninstall script not found at ${AIOMNE_AGENT_DIR} (nothing to remove)"
  ${EndIf}
  Pop $R0
!macroend

; --- Tauri 2.x hook names (the ones inserted by the generated installer.nsi) ------
!macro NSIS_HOOK_POSTINSTALL
  !insertmacro aiomneRegisterAgent
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro aiomneUnregisterAgent
!macroend

; --- electron-builder style aliases (kept for parity with the Electron installer) --
; Tauri 2.x does not insert these; they exist so the same registration logic can be
; reused if a host expects the electron-builder custom action names.
!macro customInstall
  !insertmacro aiomneRegisterAgent
!macroend

!macro customUnInstall
  !insertmacro aiomneUnregisterAgent
!macroend

!endif
