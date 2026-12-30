// アプリの更新: 公開している latest.json を見て、新しい版があれば入れて開き直す。
// 置き場所は `tauri.conf.json` の `plugins.updater`（配布用のリポジトリの latest.json）。
// 中身が本物かは、ビルドに埋めた公開鍵で確かめる（合わないものは入れない）。
// 自動の確認（起動の少しあとと、その後1時間おき。スリープ復帰後は次の見回りで）は、新しい版を裏で受け取り、
// 「最新版がリリースされています」のポップアップで知らせる。「更新する」で入れ替えて開き直し、「あとで」を押した版は
// 次に起動するまで（または次の版が出るまで）出し直さない。ポップアップを待たずに終了したときは、終了時に入れ替える。
// 開いている間に入れ替えると、動いている版と同梱の画面がずれるので、入れ替えは開き直すか終了するときにする。
// 保存していない変更があるときは、画面の「変更が失われます」の確認（終了と同じ経路）を通してから入れ替える。
// メニューの「アップデートを確認…」は同じポップアップを使い、結果を必ず知らせる。
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::{Update, UpdaterExt};

/// 新しい版を確かめる間隔
const INTERVAL: Duration = Duration::from_secs(60 * 60);
/// 時刻を見に起きる間隔。スリープ中は進まないので、復帰したあと最大この間隔で取りこぼしを拾う
const TICK: Duration = Duration::from_secs(30);

/// 裏で受け取った新しい版。入れ替えは「更新する」か、アプリを終了するとき
#[derive(Default)]
pub struct Pending(Mutex<Option<(Update, Vec<u8>)>>);

/// ポップアップの状態（アプリが動いている間だけ。次の起動で忘れる）
#[derive(Default)]
pub struct Prompt {
    /// 「あとで」を押した版
    declined: Mutex<Option<String>>,
    /// いまポップアップが出ている
    showing: AtomicBool,
    /// 未保存の確認を通って終了したら、入れ替えたあとに開き直す
    relaunch: AtomicBool,
}

/// 確認する時刻か。初回、間隔が過ぎたとき、時計が戻ったときは true（スリープ復帰後の取りこぼしを防ぐ）
fn is_due(last: Option<SystemTime>, now: SystemTime, interval: Duration) -> bool {
    match last {
        None => true,
        Some(last) => now.duration_since(last).map_or(true, |elapsed| elapsed >= interval),
    }
}

/// この版のポップアップを出してよいか（「あとで」を押した版は出さない）
fn should_offer(declined: Option<&str>, version: &str) -> bool {
    declined != Some(version)
}

fn text<'a>(language: &str, ja: &'a str, en: &'a str) -> &'a str {
    if language == "ja" { ja } else { en }
}

fn log(stage: &str, extra: serde_json::Value) {
    let mut body = serde_json::json!({ "stage": stage });
    if let (Some(map), Some(extra)) = (body.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            map.insert(key.clone(), value.clone());
        }
    }
    crate::log(&body.to_string());
}

/// 起動の少しあと（画面の読み込みを邪魔しない）と、その後1時間おきに確かめる
pub fn check_after_start(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(8));
        let mut last: Option<SystemTime> = None;
        loop {
            let now = SystemTime::now();
            if is_due(last, now, INTERVAL) {
                last = Some(now);
                // 1回の確認で panic しても、次の確認は続ける
                crate::guard::run("update-check", || tauri::async_runtime::block_on(fetch_in_background(app.clone())));
            }
            std::thread::sleep(TICK);
        }
    });
}

/// 新しい版があれば、尋ねずに受け取っておき、受け取れたらポップアップで知らせる。通信の失敗は記録だけして次回に回す
async fn fetch_in_background(app: AppHandle) {
    log("update-check", serde_json::json!({ "silent": true }));
    let update = match updater(&app) {
        Ok(updater) => updater.check().await,
        Err(error) => Err(error),
    };
    let update = match update {
        Ok(Some(update)) => update,
        Ok(None) => return log("update-none", serde_json::json!({})),
        Err(error) => return log("update-error", serde_json::json!({ "error": error.to_string() })),
    };
    let state = app.state::<Pending>();
    let already = state.0.lock().ok().is_some_and(|p| p.as_ref().is_some_and(|(u, _)| u.version == update.version));
    if !already {
        log("update-available", serde_json::json!({ "version": update.version }));
        match update.download(|_, _| {}, || {}).await {
            Ok(bytes) => {
                if let Ok(mut pending) = state.0.lock() {
                    log("update-downloaded", serde_json::json!({ "version": update.version }));
                    *pending = Some((update.clone(), bytes));
                }
            }
            Err(error) => return log("update-error", serde_json::json!({ "error": error.to_string() })),
        }
    }
    // ROOTLORE_UPDATE_PROMPT=off は、窓を閉じて終了する自動テスト（scripts/test-windows-updater.ps1）用。ポップアップを出さず、終了時に入れ替える
    if std::env::var("ROOTLORE_UPDATE_PROMPT").is_ok_and(|v| v == "off") {
        return;
    }
    let language = crate::menu::language(&app);
    ask(&app, &language, update, false);
}

/// アプリを終了するときに、受け取っておいた新しい版に入れ替える（次に開くと新しい版になる）。
/// 「更新する」から未保存の確認を通って終了したときは、入れ替えたあとに開き直す
pub fn install_pending(app: &AppHandle) {
    let Some(state) = app.try_state::<Pending>() else { return };
    let Some((update, bytes)) = state.0.lock().ok().and_then(|mut p| p.take()) else { return };
    let relaunch = app.try_state::<Prompt>().is_some_and(|p| p.relaunch.load(Ordering::SeqCst));
    // RunEvent::Exit runs on the event-loop thread, including the updater's cleanup hook.
    // NSIS normally relaunches the app, but closing Rootlore should leave it closed.
    #[cfg(windows)]
    let update = if relaunch { update } else { update.restart_after_install(false) };
    log("update-install-on-exit", serde_json::json!({ "version": update.version, "relaunch": relaunch }));
    match update.install(&bytes) {
        Ok(()) => {
            log("update-installed-on-exit", serde_json::json!({ "version": update.version }));
            // Windows のインストーラーは自分で開き直す
            #[cfg(not(windows))]
            if relaunch {
                tauri::process::restart(&app.env());
            }
        }
        Err(error) => log("update-error", serde_json::json!({ "error": error.to_string() })),
    }
}

/// 画面の確認で「戻る」（編集を続ける）が選ばれた。入れ替えたあとの開き直しは取りやめる
pub fn cancel_relaunch(app: &AppHandle) {
    if let Some(prompt) = app.try_state::<Prompt>() {
        prompt.relaunch.store(false, Ordering::SeqCst);
    }
}

/// メニューの「アップデートを確認…」から。結果は必ず知らせる
pub fn check_from_menu(app: AppHandle) {
    tauri::async_runtime::spawn(async move { check(app).await });
}

/// 配布元の指定。製品版は tauri.conf.json の場所と公開鍵だけを使う。
/// 試験用ビルド（debug）だけ、環境変数で場所と公開鍵を差し替えて偽の新版で確かめられる
fn updater(app: &AppHandle) -> tauri_plugin_updater::Result<tauri_plugin_updater::Updater> {
    #[allow(unused_mut)]
    let mut builder = app.updater_builder();
    #[cfg(debug_assertions)]
    {
        if let Ok(endpoint) = std::env::var("ROOTLORE_TEST_UPDATE_ENDPOINT") {
            if let Ok(url) = endpoint.parse() {
                builder = builder.endpoints(vec![url])?;
            }
        }
        if let Ok(pubkey) = std::env::var("ROOTLORE_TEST_UPDATE_PUBKEY") {
            builder = builder.pubkey(pubkey);
        }
    }
    builder.build()
}

async fn check(app: AppHandle) {
    let language = crate::menu::language(&app);
    log("update-check", serde_json::json!({ "silent": false }));
    let updater = match updater(&app) {
        Ok(updater) => updater,
        Err(error) => {
            log("update-error", serde_json::json!({ "error": error.to_string() }));
            alert(&app, &language, "更新を確認できませんでした。", "Could not check for updates.");
            return;
        }
    };
    match updater.check().await {
        Ok(Some(update)) => {
            log("update-available", serde_json::json!({ "version": update.version }));
            // メニューからは、「あとで」を押した版でも出す（「あとで」の記録は変えない）
            if let Offer::AlreadyShowing = ask(&app, &language, update, true) {
                alert(&app, &language, "最新版のお知らせがすでに出ています。", "The new version notice is already open.");
            }
        }
        Ok(None) => {
            log("update-none", serde_json::json!({}));
            let version = app.package_info().version.to_string();
            alert(
                &app,
                &language,
                &format!("いまが最新です（バージョン {version}）。"),
                &format!("You're up to date (version {version})."),
            );
        }
        Err(error) => {
            log("update-error", serde_json::json!({ "error": error.to_string() }));
            alert(&app, &language, "更新を確認できませんでした。", "Could not check for updates.");
        }
    }
}

fn alert(app: &AppHandle, language: &str, ja: &str, en: &str) {
    app.dialog()
        .message(text(language, ja, en))
        .title("Rootlore")
        .buttons(MessageDialogButtons::Ok)
        .show(|_| {});
}

/// 「最新版がリリースされています」のポップアップ。「更新する」で入れ替えて開き直し、「あとで」は次の起動か次の版まで出さない
fn ask(app: &AppHandle, language: &str, update: Update, force: bool) -> Offer {
    let Some(prompt) = app.try_state::<Prompt>() else { return Offer::Skipped };
    let declined = prompt.declined.lock().ok().and_then(|d| d.clone());
    if !force && !should_offer(declined.as_deref(), &update.version) {
        return Offer::Skipped;
    }
    // 出ている最中にもう1つ出さない
    if prompt.showing.swap(true, Ordering::SeqCst) {
        return Offer::AlreadyShowing;
    }
    let message = if language == "ja" {
        format!("最新版がリリースされています（バージョン {}）。\n更新して再起動しますか？", update.version)
    } else {
        format!("A new version has been released (version {}).\nUpdate and restart?", update.version)
    };
    let ok = text(language, "更新する", "Update").to_string();
    let later = text(language, "あとで", "Later").to_string();
    let handle = app.clone();
    let language = language.to_string();
    show_prompt(app, message, ok, later, move |proceed| {
        if let Some(prompt) = handle.try_state::<Prompt>() { prompt.showing.store(false, Ordering::SeqCst); }
        if !proceed {
            log("update-declined", serde_json::json!({ "version": update.version }));
            if let Some(prompt) = handle.try_state::<Prompt>() {
                if let Ok(mut declined) = prompt.declined.lock() { *declined = Some(update.version.clone()); }
            }
            return;
        }
        let app = handle.clone();
        tauri::async_runtime::spawn(async move { accept(app, language, update).await });
    });
    Offer::Shown
}

enum Offer {
    Shown,
    /// 「あとで」を押した版
    Skipped,
    /// 別のポップアップが出ている
    AlreadyShowing,
}

#[cfg(not(debug_assertions))]
fn show_prompt(app: &AppHandle, message: String, ok: String, later: String, on_answer: impl FnOnce(bool) + Send + 'static) {
    app.dialog().message(message).title("Rootlore").buttons(MessageDialogButtons::OkCancelCustom(ok, later)).show(on_answer);
}

/// 試験用ビルドだけ、ROOTLORE_TEST_UPDATE_ANSWER=update|later で画面を出さずに答える（ログに文面を残す）
#[cfg(debug_assertions)]
fn show_prompt(app: &AppHandle, message: String, ok: String, later: String, on_answer: impl FnOnce(bool) + Send + 'static) {
    if let Ok(answer) = std::env::var("ROOTLORE_TEST_UPDATE_ANSWER") {
        log("update-prompt-test", serde_json::json!({ "message": message, "ok": ok, "later": later, "answer": answer }));
        return on_answer(answer == "update");
    }
    app.dialog().message(message).title("Rootlore").buttons(MessageDialogButtons::OkCancelCustom(ok, later)).show(on_answer);
}

/// 「更新する」。未保存の変更がなければ入れ替えて開き直し、あれば画面の確認を通して終了し、入れ替えて開き直す
async fn accept(app: AppHandle, language: String, update: Update) {
    let cached = app.try_state::<Pending>().and_then(|state| {
        let mut pending = state.0.lock().ok()?;
        if pending.as_ref().is_some_and(|(u, _)| u.version == update.version) { pending.take().map(|(_, bytes)| bytes) } else { None }
    });
    let bytes = match cached {
        Some(bytes) => bytes,
        None => match update.download(|_, _| {}, || {}).await {
            Ok(bytes) => bytes,
            Err(error) => {
                log("update-error", serde_json::json!({ "error": error.to_string() }));
                return alert(&app, &language, "更新を入れられませんでした。", "Could not install the update.");
            }
        },
    };
    if crate::menu::has_unsaved(&app) {
        // 終了と同じ確認（保存するか、戻って編集を続ける）に回す。保存できたら終了し、終了時に入れ替えて開き直す
        if let (Some(pending), Some(prompt)) = (app.try_state::<Pending>(), app.try_state::<Prompt>()) {
            if let Ok(mut slot) = pending.0.lock() { *slot = Some((update.clone(), bytes)); }
            prompt.relaunch.store(true, Ordering::SeqCst);
        }
        log("update-wait-unsaved", serde_json::json!({ "version": update.version }));
        crate::menu::ask_before_quit(&app);
        return;
    }
    log("update-install", serde_json::json!({ "version": update.version }));
    match update.install(&bytes) {
        Ok(()) => {
            log("update-installed", serde_json::json!({ "version": update.version }));
            app.restart();
        }
        Err(error) => {
            log("update-error", serde_json::json!({ "error": error.to_string() }));
            alert(&app, &language, "更新を入れられませんでした。", "Could not install the update.");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_at_launch_then_each_hour_even_after_sleep() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        assert!(is_due(None, t0, INTERVAL));
        assert!(!is_due(Some(t0), t0 + Duration::from_secs(59 * 60), INTERVAL));
        assert!(is_due(Some(t0), t0 + INTERVAL, INTERVAL));
        // 8時間スリープしたあとの最初の見回りで、確認する
        assert!(is_due(Some(t0), t0 + Duration::from_secs(8 * 3600), INTERVAL));
        // 時計が戻ったときも確認する
        assert!(is_due(Some(t0), t0 - Duration::from_secs(10), INTERVAL));
    }

    #[test]
    fn later_hides_only_that_version() {
        assert!(should_offer(None, "0.0.34"));
        assert!(!should_offer(Some("0.0.34"), "0.0.34"));
        assert!(should_offer(Some("0.0.34"), "0.0.35"));
    }
}

