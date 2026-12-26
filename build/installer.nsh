; Custom NSIS hooks, included by electron-builder (nsis.include).

; On a real uninstall (not during an automatic update):
;  1. remove the "Start with Windows" entry created by electron/services/startupService.js
;     (the value name must match RUN_KEY_NAME in that file);
;  2. leave the app as if freshly installed: the app itself clears its data first
;     (electron/services/uninstallReset.js - it KEEPS the Voucher Approval scan position
;     "Scanned up to AlterID" and the license), then what is left in its data folder is
;     removed except the database file and Chromium's "Local State" (the license key).
; This runs before the program files are removed, so the app's exe is still there.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "WhatsApp Tally Connector"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "WhatsApp Tally Connector"

    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --wtc-uninstall-reset'
    Sleep 1500 ; let the app's helper processes close their cache files

    Push $R0
    Push $R1
    Push $R2
    StrCpy $R2 "$APPDATA\WhatsApp Tally Connector"
    ${if} ${FileExists} "$R2\*.*"
      FindFirst $R0 $R1 "$R2\*"
      ${DoWhile} $R1 != ""
        ${if} $R1 != "."
        ${andIf} $R1 != ".."
        ${andIf} $R1 != "connector.db"
        ${andIf} $R1 != "connector.db-wal"
        ${andIf} $R1 != "connector.db-shm"
        ${andIf} $R1 != "Local State"
          ${if} ${FileExists} "$R2\$R1\*.*"
            RMDir /r "$R2\$R1"
          ${else}
            Delete "$R2\$R1"
          ${endIf}
        ${endIf}
        FindNext $R0 $R1
      ${Loop}
      FindClose $R0
    ${endIf}
    Pop $R2
    Pop $R1
    Pop $R0
  ${endIf}
!macroend
