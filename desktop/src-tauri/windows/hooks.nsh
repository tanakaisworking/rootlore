; Rootlore の NSIS インストーラーに差し込む処理（tauri.windows.conf.json の installerHooks）。
; アプリが起動時に作る bin\rootlore.exe（src/cli_path.rs）は、インストーラーの一覧に無いので、ここで消す。
; PATH の項目は残すが、無いフォルダは無視される。更新（/UPDATE）のときは消さない（次の起動まで rootlore が無くならないように）。
; sync run などで rootlore.exe が動いていて消せないときは、再起動のときに消す。
; その前に、常駐の同期を自動起動（HKCU の Run）から外して止める（rootlore sync uninstall。窓を出さない nsExec で動かす）。
; 外さないと、消えた rootlore.exe をログインのたびに起こそうとする。

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ${If} ${FileExists} "$INSTDIR\bin\rootlore.exe"
      nsExec::Exec '"$INSTDIR\bin\rootlore.exe" sync uninstall'
      Pop $0
    ${EndIf}
    Delete /REBOOTOK "$INSTDIR\bin\rootlore.exe"
    Delete /REBOOTOK "$INSTDIR\bin\rootlore.exe.*"
    RMDir /REBOOTOK "$INSTDIR\bin"
  ${EndIf}
!macroend
