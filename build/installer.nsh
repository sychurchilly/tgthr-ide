; Extra steps for the Windows installer.
;
; After TGTHR's own files are in place, fetch the AI agents (Claude, ChatGPT / Codex, Kimi)
; from their makers' official packages, so they are ready before TGTHR is first opened. TGTHR's own
; program acts as the runtime for this. It never fails the installation: anything it cannot fetch
; now (no internet, for example) is fetched the first time TGTHR starts.

!macro customInstall
  DetailPrint "Installing AI agents: Claude, ChatGPT / Codex, Kimi (about 1 GB)."
  DetailPrint "This is a one-time download and can take a few minutes..."
  System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")i'
  ${if} ${isUpdated}
    nsExec::ExecToLog '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "$INSTDIR\resources\app\scripts\install-agents.js"'
  ${else}
    nsExec::ExecToLog '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "$INSTDIR\resources\app\scripts\install-agents.js" --fresh'
  ${endIf}
  Pop $0
  ; Remove the setting again so that starting TGTHR from the installer opens the editor as normal.
  System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)i'
  DetailPrint "AI agents step finished."
!macroend
