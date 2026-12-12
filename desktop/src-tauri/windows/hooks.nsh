; Rootlore の NSIS インストーラーに差し込む処理（tauri.windows.conf.json の installerHooks）。
; アプリが起動時に作る bin\rootlore.exe（src/cli_path.rs）は、インストーラーの一覧に無いので、ここで消す。
; PATH の項目は残すが、無いフォルダは無視される。

!macro NSIS_HOOK_PREUNINSTALL
  Delete "$INSTDIR\bin\rootlore.exe"
  Delete "$INSTDIR\bin\rootlore.exe.*"
  RMDir "$INSTDIR\bin"
!macroend
