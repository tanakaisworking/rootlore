fn main() {
    // アプリの命令を、画面から呼べる許可の対象にする（capabilities/remote.json と sync.json）
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "report",
            "mcp_result",
            "set_menu_state",
            "finish_quit",
            "quit_ack",
            "quit_cancel",
            "set_error_reports",
            "sync_overview",
            "sync_pick_folder",
            "sync_action",
            "sync_progress",
            "sync_folder_state",
            "sync_cancel_login",
            "sync_open_in_obsidian",
            "sync_reveal_folder",
        ])),
    )
    .expect("failed to run tauri-build");
}
