// 常駐同期の OS 通知。周回のあとの様子（食い違い、ログイン切れ、一括削除の停止、上限超え、Public 化による停止）を前回と比べ、
// 新しく起きたものだけを知らせる。同じ種類は1分に1回までにまとめ、その間に起きたものは窓が明けたときに最新の内容で1回出す。
// 送り先（Sink）は差し替えられる。テストでは記録するだけの送り先を使い、実際の OS 通知は出さない。
// 通知の文には件数だけを書き、ファイル名は書かない（通知センターの履歴に残るため）。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::time::{Duration, Instant};

/** 同じ種類の通知の間隔 */
pub const ALERT_GAP: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum AlertKind {
    Conflict,
    Login,
    MassDelete,
    OverLimit,
    Public,
}

impl AlertKind {
    pub fn code(self) -> &'static str {
        match self {
            AlertKind::Conflict => "conflict",
            AlertKind::Login => "login",
            AlertKind::MassDelete => "deletes",
            AlertKind::OverLimit => "limit",
            AlertKind::Public => "public",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Alert {
    pub kind: AlertKind,
    pub body: String,
}

pub type Sink = Box<dyn FnMut(&Alert) + Send>;

/// 周回のあとの、知らせる対象の様子
#[derive(Default, Clone, Debug, PartialEq)]
pub struct Snapshot {
    /// 未解消の食い違いの写し
    pub conflicts: BTreeSet<String>,
    pub login_needed: bool,
    pub public_stop: bool,
    /// 一括削除の守りで止めている削除
    pub paused_deletes: BTreeSet<String>,
    /// 上限を超えて送っていないファイル
    pub over_limit: BTreeSet<String>,
}

/// 前回から新しく起きたことの通知（純関数）
pub fn changes(before: &Snapshot, after: &Snapshot) -> Vec<Alert> {
    let mut out = vec![];
    let grew = |a: &BTreeSet<String>, b: &BTreeSet<String>| b.iter().any(|p| !a.contains(p));
    if grew(&before.conflicts, &after.conflicts) {
        out.push(Alert {
            kind: AlertKind::Conflict,
            body: format!("食い違いが {} 件あります。元のノートを直して、.conflicted- の写しを消すと解消します（rootlore sync status）", after.conflicts.len()),
        });
    }
    if after.login_needed && !before.login_needed {
        out.push(Alert { kind: AlertKind::Login, body: "ログインが切れたので、同期を止めています。rootlore login を実行してください".into() });
    }
    if grew(&before.paused_deletes, &after.paused_deletes) {
        out.push(Alert {
            kind: AlertKind::MassDelete,
            body: format!(
                "一度に {} 件消えたので、GitHub では消さずに止めています（rootlore sync confirm-deletes で消す / rootlore sync restore で戻す）",
                after.paused_deletes.len()
            ),
        });
    }
    if grew(&before.over_limit, &after.over_limit) {
        out.push(Alert { kind: AlertKind::OverLimit, body: format!("大きすぎて送れないファイルが {} 件あります（rootlore sync status）", after.over_limit.len()) });
    }
    if after.public_stop && !before.public_stop {
        out.push(Alert { kind: AlertKind::Public, body: "リポジトリが Public になったので、同期を止めました（rootlore sync status）".into() });
    }
    out
}

pub struct Notifier {
    sink: Sink,
    sent: HashMap<AlertKind, Instant>,
    waiting: BTreeMap<AlertKind, Alert>,
    before: Snapshot,
}

impl Notifier {
    pub fn new(sink: Sink) -> Notifier {
        Notifier { sink, sent: HashMap::new(), waiting: BTreeMap::new(), before: Snapshot::default() }
    }

    /// 起動直後の様子を、知らせずに基準にする（起こし直すたびに同じ問題を知らせない）。
    /// 未解消の食い違いだけは、起動したときにも1回知らせる（直す操作が要るため）
    pub fn prime(&mut self, now: Instant, mut start: Snapshot) {
        let conflicts = std::mem::take(&mut start.conflicts);
        self.before = start.clone();
        self.observe(now, Snapshot { conflicts, ..start });
    }

    /// 周回のあとの様子を受け取り、新しく起きたことを知らせる
    pub fn observe(&mut self, now: Instant, after: Snapshot) {
        for alert in changes(&self.before, &after) {
            self.raise(now, alert);
        }
        // 解消したものは、まとめ待ちからも外す（直したあとに古い知らせを出さない）
        let keep = |kind: &AlertKind| match kind {
            AlertKind::Conflict => !after.conflicts.is_empty(),
            AlertKind::Login => after.login_needed,
            AlertKind::MassDelete => !after.paused_deletes.is_empty(),
            AlertKind::OverLimit => !after.over_limit.is_empty(),
            AlertKind::Public => after.public_stop,
        };
        self.waiting.retain(|kind, _| keep(kind));
        self.before = after;
    }

    fn raise(&mut self, now: Instant, alert: Alert) {
        match self.sent.get(&alert.kind) {
            Some(at) if now.duration_since(*at) < ALERT_GAP => {
                self.waiting.insert(alert.kind, alert);
            }
            _ => self.send(now, alert),
        }
    }

    fn send(&mut self, now: Instant, alert: Alert) {
        self.sent.insert(alert.kind, now);
        (self.sink)(&alert);
    }

    /// まとめ待ちのうち、間隔が明けたものを出す
    pub fn flush(&mut self, now: Instant) {
        let due: Vec<AlertKind> = self.waiting.keys().copied().filter(|k| self.sent.get(k).is_none_or(|at| now.duration_since(*at) >= ALERT_GAP)).collect();
        for kind in due {
            if let Some(alert) = self.waiting.remove(&kind) {
                self.send(now, alert);
            }
        }
    }
}

/// Windows のトースト通知を出す PowerShell。文は環境変数で渡す（スクリプトに埋め込まないので、どんな文字でもスクリプトとして読まれない）。
/// XML は DOM で組む（文の < や & がそのまま文字になる）。音は鳴らさない
#[cfg_attr(not(windows), allow(dead_code))]
pub const TOAST_SCRIPT: &str = "$ErrorActionPreference='Stop'; \
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]; \
$x=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); \
$t=$x.GetElementsByTagName('text'); \
[void]$t.Item(0).AppendChild($x.CreateTextNode($env:ROOTLORE_TOAST_TITLE)); \
[void]$t.Item(1).AppendChild($x.CreateTextNode($env:ROOTLORE_TOAST_BODY)); \
$a=$x.CreateElement('audio'); $a.SetAttribute('silent','true'); [void]$x.DocumentElement.AppendChild($a); \
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:ROOTLORE_TOAST_APP).Show([Windows.UI.Notifications.ToastNotification]::new($x))";

/// トーストの送り主。アプリに同梱した CLI なら Rootlore アプリ（スタートメニューのショートカットが持つ ID）、
/// 単体で入れた CLI なら PowerShell（登録のないアプリ ID のトーストは表示されないため）
#[cfg_attr(not(windows), allow(dead_code))]
pub fn toast_app_id(in_app: bool) -> &'static str {
    if in_app {
        "jp.hibachi.rootlore"
    } else {
        r"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
    }
}

/// OS の通知（macOS は通知センター、Windows はトースト。音は鳴らさない）。ほかの OS は、ログに残すだけ
pub fn os_sink() -> Sink {
    Box::new(|alert: &Alert| {
        super::daemon::log(&format!("notify kind={}", alert.kind.code()));
        #[cfg(target_os = "macos")]
        {
            // 文は引数で渡す（スクリプトに埋め込まないので、どんな文字でもスクリプトとして読まれない）。
            // 終わるのを待たない（通知が止まっても、同期は止めない）。終わったら別のスレッドで後始末する
            let result = std::process::Command::new("/usr/bin/osascript")
                .args(["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", "Rootlore", &alert.body])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn();
            match result {
                Ok(mut child) => {
                    std::thread::spawn(move || {
                        let _ = child.wait();
                    });
                }
                Err(e) => super::daemon::log(&format!("notify-failed kind={} error={e}", alert.kind.code())),
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let in_app = std::env::current_exe().is_ok_and(|exe| super::windows_run::in_app_install(&exe));
            let system = std::env::var_os("SystemRoot").map(std::path::PathBuf::from).unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"));
            let result = std::process::Command::new(system.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
                .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", TOAST_SCRIPT])
                .env("ROOTLORE_TOAST_TITLE", "Rootlore")
                .env("ROOTLORE_TOAST_BODY", &alert.body)
                .env("ROOTLORE_TOAST_APP", toast_app_id(in_app))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
            match result {
                Ok(mut child) => {
                    std::thread::spawn(move || {
                        let _ = child.wait();
                    });
                }
                Err(e) => super::daemon::log(&format!("notify-failed kind={} error={e}", alert.kind.code())),
            }
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        let _ = alert;
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn recorder() -> (Notifier, Arc<Mutex<Vec<Alert>>>) {
        let got = Arc::new(Mutex::new(vec![]));
        let g = got.clone();
        (Notifier::new(Box::new(move |a: &Alert| g.lock().unwrap().push(a.clone()))), got)
    }

    fn set(items: &[&str]) -> BTreeSet<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn only_new_problems_are_announced() {
        let empty = Snapshot::default();
        let all = Snapshot {
            conflicts: set(&["a.conflicted-1.md"]),
            login_needed: true,
            public_stop: true,
            paused_deletes: set(&["x.md"]),
            over_limit: set(&["big.png"]),
        };
        let kinds: Vec<AlertKind> = changes(&empty, &all).iter().map(|a| a.kind).collect();
        assert_eq!(kinds, [AlertKind::Conflict, AlertKind::Login, AlertKind::MassDelete, AlertKind::OverLimit, AlertKind::Public]);
        // 同じ様子が続くだけなら、何も出さない
        assert!(changes(&all, &all).is_empty());
        // 食い違いが1つ解消して別の1つが増えたら、知らせる
        let other = Snapshot { conflicts: set(&["b.conflicted-2.md"]), ..all.clone() };
        assert_eq!(changes(&all, &other).len(), 1);
        // 通知の文にファイル名を書かない
        for a in changes(&empty, &all) {
            assert!(!a.body.contains("conflicted-1") && !a.body.contains("big.png") && !a.body.contains("x.md"), "{}", a.body);
        }
    }

    #[test]
    fn the_same_kind_is_sent_at_most_once_a_minute_and_the_rest_is_gathered() {
        let (mut n, got) = recorder();
        let t0 = Instant::now();
        let with = |names: &[&str]| Snapshot { conflicts: set(names), ..Default::default() };
        n.observe(t0, with(&["a"]));
        n.observe(t0 + Duration::from_secs(5), with(&["a", "b"]));
        n.observe(t0 + Duration::from_secs(20), with(&["a", "b", "c"]));
        // ほかの種類は、別に数える
        n.observe(t0 + Duration::from_secs(21), Snapshot { login_needed: true, ..with(&["a", "b", "c"]) });
        assert_eq!(got.lock().unwrap().len(), 2);
        n.flush(t0 + Duration::from_secs(59));
        assert_eq!(got.lock().unwrap().len(), 2);
        n.flush(t0 + Duration::from_secs(60));
        let sent = got.lock().unwrap().clone();
        assert_eq!(sent.len(), 3);
        // まとめたものは、最新の件数で1回だけ
        assert_eq!(sent[2].kind, AlertKind::Conflict);
        assert!(sent[2].body.contains("3 件"), "{}", sent[2].body);
        n.flush(t0 + Duration::from_secs(200));
        assert_eq!(got.lock().unwrap().len(), 3);
    }

    #[test]
    fn a_problem_solved_while_waiting_is_not_announced_later() {
        let (mut n, got) = recorder();
        let t0 = Instant::now();
        n.observe(t0, Snapshot { conflicts: set(&["a"]), ..Default::default() });
        n.observe(t0 + Duration::from_secs(10), Snapshot { conflicts: set(&["b"]), ..Default::default() });
        n.observe(t0 + Duration::from_secs(30), Snapshot::default());
        n.flush(t0 + Duration::from_secs(90));
        assert_eq!(got.lock().unwrap().len(), 1);
    }

    #[test]
    fn starting_again_announces_only_open_conflicts() {
        let (mut n, got) = recorder();
        let t0 = Instant::now();
        let start = Snapshot { conflicts: set(&["a"]), login_needed: true, over_limit: set(&["big.png"]), paused_deletes: set(&["x.md"]), public_stop: false };
        n.prime(t0, start.clone());
        let kinds: Vec<AlertKind> = got.lock().unwrap().iter().map(|a| a.kind).collect();
        assert_eq!(kinds, [AlertKind::Conflict]);
        n.observe(t0 + Duration::from_secs(90), start);
        assert_eq!(got.lock().unwrap().len(), 1);
    }
}
