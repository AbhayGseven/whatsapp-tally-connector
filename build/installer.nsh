; Custom NSIS hooks, included by electron-builder (nsis.include).

; On a real uninstall (not during an automatic update), remove the
; "Start with Windows" entry created by electron/services/startupService.js.
; The value name must match RUN_KEY_NAME in that file.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "WhatsApp Tally Connector"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "WhatsApp Tally Connector"
  ${endIf}
!macroend
