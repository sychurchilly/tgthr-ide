; Extra steps for the Windows installer.
;
; After Spark's own files are in place, fetch the AI agents (Claude, ChatGPT / Codex, Kimi, Qwen)
; from their makers' official packages, so they are ready before Spark is first opened. Spark's own
; program acts as the runtime for this. It never fails the installation: anything it cannot fetch
; now (no internet, for example) is fetched the first time Spark starts.

!macro customInstall
  DetailPrint "Installing AI agents: Claude, ChatGPT / Codex, Kimi, Qwen (about 1.2 GB)."
  DetailPrint "This is a one-time download and can take a few minutes..."
  System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")i'
  nsExec::ExecToLog '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "$INSTDIR\resources\app\scripts\install-agents.js"'
  Pop $0
  ; Remove the setting again so that starting Spark from the installer opens the editor as normal.
  System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)i'
  DetailPrint "AI agents step finished."
!macroend
