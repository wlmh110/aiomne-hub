; AIOmne NSIS custom actions.
;
; Included by the electron-builder NSIS template (nsis.include in
; apps/desktop/electron-builder.yml) and executed from <install>\resources\agent\:
;
;   customInstall    -> install-agent.ps1   registers the per-user scheduled task AIOmne-Agent
;   customUnInstall  -> uninstall-agent.ps1 removes it again
;
; Both actions are best effort: a failure to register the agent never aborts the install or
; uninstall (the desktop app still works; the scripts can be re-run by hand from
; <install>\resources\agent\).
;
; Hub/room/token/mode come from the bundled agent-config.json. The user can override it at
; install time, in order of precedence:
;   1. AIOmne-Setup-<version>.exe --config=<path to agent-config.json>
;   2. environment variable AIOMNE_AGENT_CONFIG=<path>
;   3. agent-config.json dropped next to the installer .exe
;   4. the bundled default (ws://127.0.0.1:8787, room main, mode plan, empty token)
;
; ASCII only: NSIS 3 does not care about the code page, but the PowerShell scripts this file
; invokes are parsed by Windows PowerShell 5.1.

!ifndef AIOMNE_INSTALLER_NSH
!define AIOMNE_INSTALLER_NSH

!define AIOMNE_AGENT_DIR "$INSTDIR\resources\agent"
!define AIOMNE_POWERSHELL "$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"

; Resolve the effective config path into $R1 (empty = bundled default only).
; Sets $R3 to "1" when --config was passed WITHOUT '=' (the form StdUtils cannot parse),
; so customInstall can point the user at --config=<path>.
; Clobbers $R0, $R1, $R2, $R3.
!macro aiomneResolveAgentConfig
  StrCpy $R1 ""
  StrCpy $R3 "0"
  ${StdUtils.GetParameter} $R1 "config" ""
  ${If} $R1 == ""
    ${StdUtils.TestParameter} $R2 "config"
    ${If} $R2 == "true"
      StrCpy $R3 "1"
    ${EndIf}
    ClearErrors
    ReadEnvStr $R1 "AIOMNE_AGENT_CONFIG"
  ${EndIf}
  ${If} $R1 == ""
  ${AndIf} ${FileExists} "$EXEDIR\agent-config.json"
    StrCpy $R1 "$EXEDIR\agent-config.json"
  ${EndIf}
!macroend

; Per-user only: hide the "Install for all users / Just me" page and never elevate.
; (electron-builder's assisted installer calls this before showing the install-mode page.)
!macro customInstallMode
  StrCpy $isForceMachineInstall "0"
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInstall
  Push $R0
  Push $R1
  Push $R2
  Push $R3

  !insertmacro aiomneResolveAgentConfig
  ${If} $R3 == "1"
    DetailPrint "AIOmne: --config was passed without '=' - use --config=<path>"
    ${IfNot} ${Silent}
      MessageBox MB_ICONEXCLAMATION|MB_OK "AIOmne: the --config option needs the '=' form:$\r$\n$\r$\n  AIOmne-Setup.exe --config=<path to agent-config.json>$\r$\n$\r$\n(or set the AIOMNE_AGENT_CONFIG environment variable, or drop agent-config.json next to the installer). The bundled defaults are used for this install."
    ${EndIf}
  ${EndIf}
  ${If} $R1 != ""
    ${If} ${FileExists} "$R1"
      DetailPrint "AIOmne: agent config override: $R1"
      ; CopyFiles overwrites, but delete first so a read-only bundled copy cannot win.
      Delete "${AIOMNE_AGENT_DIR}\agent-config.json"
      CopyFiles /SILENT "$R1" "${AIOMNE_AGENT_DIR}\agent-config.json"
      ${If} ${FileExists} "${AIOMNE_AGENT_DIR}\agent-config.json"
        DetailPrint "AIOmne: agent config written to ${AIOMNE_AGENT_DIR}\agent-config.json"
      ${Else}
        DetailPrint "AIOmne: WARNING could not copy agent config, using bundled defaults"
      ${EndIf}
    ${Else}
      DetailPrint "AIOmne: agent config '$R1' not found, using bundled defaults"
      ${IfNot} ${Silent}
        MessageBox MB_ICONEXCLAMATION|MB_OK "AIOmne: the agent config file was not found:$\r$\n$R1$\r$\n$\r$\nThe bundled default agent-config.json will be used. To point this machine at your hub, reinstall with:$\r$\n  AIOmne-Setup.exe --config=<path to agent-config.json>"
      ${EndIf}
    ${EndIf}
  ${Else}
    DetailPrint "AIOmne: using bundled default agent config"
  ${EndIf}

  ; The node/electron runtime is resolved by install-agent.ps1; it registers the scheduled
  ; task, writes agent-runtime.json and starts the task when a token is configured.
  ${If} ${FileExists} "${AIOMNE_AGENT_DIR}\install-agent.ps1"
    DetailPrint "AIOmne: registering per-user scheduled task 'AIOmne-Agent'..."
    nsExec::ExecToLog `"${AIOMNE_POWERSHELL}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${AIOMNE_AGENT_DIR}\install-agent.ps1" -Config "${AIOMNE_AGENT_DIR}\agent-config.json"`
    Pop $R0
    ${If} $R0 == "0"
      DetailPrint "AIOmne: agent scheduled task registered"
    ${Else}
      DetailPrint "AIOmne: agent registration exited with code $R0 (install continues)"
      ${IfNot} ${Silent}
        MessageBox MB_ICONEXCLAMATION|MB_OK "AIOmne was installed, but registering the background agent failed (exit code $R0).$\r$\n$\r$\nYou can retry from a normal PowerShell window:$\r$\n  powershell -ExecutionPolicy Bypass -File '$INSTDIR\resources\agent\install-agent.ps1'"
      ${EndIf}
    ${EndIf}
  ${Else}
    DetailPrint "AIOmne: WARNING agent resources missing under ${AIOMNE_AGENT_DIR}"
  ${EndIf}

  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro customUnInstall
  Push $R0
  ${If} ${FileExists} "${AIOMNE_AGENT_DIR}\uninstall-agent.ps1"
    DetailPrint "AIOmne: removing per-user scheduled task 'AIOmne-Agent'..."
    nsExec::ExecToLog `"${AIOMNE_POWERSHELL}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${AIOMNE_AGENT_DIR}\uninstall-agent.ps1"`
    Pop $R0
    DetailPrint "AIOmne: agent uninstall exited with code $R0"
  ${Else}
    DetailPrint "AIOmne: agent uninstall script not found (nothing to remove)"
  ${EndIf}
  Pop $R0
!macroend

; Note: no customRemoveFiles macro on purpose. electron-builder keeps its default file
; removal behaviour; an upgrade re-runs install-agent.ps1 from customInstall, which stops
; the previous agent process and task before registering the new one.

!endif
