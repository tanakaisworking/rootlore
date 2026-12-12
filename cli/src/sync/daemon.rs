// rootlore sync run: 同期フォルダを見張り続ける常駐。
// - ファイルの変更は notify で受け、静止 2 秒（続けて変わるときも最大 10 秒）でまとめて1周回にする。
// - 監視の取りこぼしに備えて 5 分ごとに全体を読み直し（大きさと時刻の近道を使わない）、GitHub の変更は 60 秒ごとに取り込む（最短 30 秒）。
// - 自分の書き込み（取り込み）でも監視は反応する。周回の前に手元と base を比べ、差がなければ通信しない（自分の書き込みは base と同じになる）。
// - daemon.lock で1つだけ動く。rootlore sync pause の目印があるあいだは周回しない。
// - 周回のたびに status.json を書き、新しく起きた問題を OS 通知で知らせる（alert.rs）。
// ログ（launchd では ~/Library/Logs/Rootlore/sync.log、Windows では %LOCALAPPDATA%\jp.hibachi.rootlore\logs\sync.log に自分で追記）には
// 件数と種類だけを書き、ファイル名と本文は書かない。パスはハッシュにする。
// ログは起動時と周回の前に大きさを確かめ、5MB を超えたら sync.log.1 に1世代だけ残す（launchd::keep_log_small）。
// Windows では、自動起動（Run）に起こし直す仕組みがないので、同期フォルダが変わったときは終わらずに、この中で始め直す。

use std::path::Path;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use super::alert::{self, Notifier};
use super::apply::{local_shas, Ctx, Report};
use super::config::{self, SyncConfig};
use super::launchd;
use super::scan;
use super::state::StateDir;
use super::status::{self, Daemon, DAEMON_LOCK};
use super::{context, cycle, cycle_rescan, open_dir, NOT_STARTED};
use crate::{now_secs, stamp, Lock, Result};

/** 最後の変更からこれだけ静かになったら送る */
pub const QUIET: Duration = Duration::from_secs(2);
/** 変更が続いても、最初の変更からこれだけ経ったら送る */
pub const MAX_WAIT: Duration = Duration::from_secs(10);
/** 全体を読み直す間隔 */
pub const FULL_EVERY: Duration = Duration::from_secs(300);
pub const DEFAULT_PULL_SECS: u64 = 60;
pub const MIN_PULL_SECS: u64 = 30;
const FOLDER_CHANGED: &str = "同期フォルダが変わったので、起動し直します";

/// ログの1行（時刻は UTC）
pub fn log(message: &str) {
    let line = format!("{} {message}", stamp(now_secs()));
    eprintln!("{line}");
    #[cfg(windows)]
    super::windows_run::append_log(&line);
}

/// ログに書くパスの代わり（同じパスは同じ値になるので、続けて起きたことは追える）
pub fn path_hash(path: &str) -> String {
    Sha256::digest(path.as_bytes()).iter().take(6).map(|b| format!("{b:02x}")).collect()
}

/// 変更をまとめる。静止 QUIET か、最初の変更から MAX_WAIT で送る
#[derive(Default, Debug)]
pub struct Debouncer {
    first: Option<Instant>,
    last: Option<Instant>,
}

impl Debouncer {
    pub fn push(&mut self, now: Instant) {
        self.first.get_or_insert(now);
        self.last = Some(now);
    }
    pub fn due(&self, now: Instant) -> bool {
        match (self.first, self.last) {
            (Some(first), Some(last)) => now.saturating_duration_since(last) >= QUIET || now.saturating_duration_since(first) >= MAX_WAIT,
            _ => false,
        }
    }
    pub fn clear(&mut self) {
        self.first = None;
        self.last = None;
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Job {
    /// 手元が変わった（監視から）
    Changes,
    /// 定期の取り込み
    Pull,
    /// 全体の読み直し（起動直後と 5 分ごと）
    Full,
}

impl Job {
    fn code(self) -> &'static str {
        match self {
            Job::Changes => "changes",
            Job::Pull => "pull",
            Job::Full => "full",
        }
    }
}

/// 周回の予定。どの周回も取り込みを含むので、終わるたびに次の取り込みを先に送る
#[derive(Debug)]
pub struct Schedule {
    pub pull_every: Duration,
    next_pull: Instant,
    next_full: Instant,
}

impl Schedule {
    /// 起動したらすぐに全体を読む（止まっていた間の変更をそろえる）
    pub fn new(now: Instant, pull_every: Duration) -> Schedule {
        Schedule { pull_every, next_pull: now + pull_every, next_full: now }
    }
    pub fn due(&self, now: Instant) -> Option<Job> {
        if now >= self.next_full {
            Some(Job::Full)
        } else if now >= self.next_pull {
            Some(Job::Pull)
        } else {
            None
        }
    }
    pub fn ran(&mut self, now: Instant, job: Job) {
        self.next_pull = now + self.pull_every;
        if job == Job::Full {
            self.next_full = now + FULL_EVERY;
        }
    }
    /// すぐに取り込む（一時停止から戻ったとき）
    pub fn soon(&mut self, now: Instant) {
        self.next_pull = now;
    }
}

/// 取り込みの間隔（設定の秒数。最短 30 秒）
pub fn pull_every(config: &SyncConfig) -> Duration {
    Duration::from_secs(config.interval.unwrap_or(DEFAULT_PULL_SECS).max(MIN_PULL_SECS))
}

/// 監視の知らせのうち、周回のきっかけにするもの。隠しファイル（.obsidian/ を除く）、書き込みの途中のファイル、読んだだけの知らせは外す
pub fn relevant(folder: &Path, event: &notify::Event, obsidian: bool) -> bool {
    if matches!(event.kind, notify::EventKind::Access(_)) {
        return false;
    }
    event.paths.iter().any(|path| {
        let Ok(rel) = path.strip_prefix(folder) else { return true };
        let names: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect();
        if names.is_empty() {
            return true;
        }
        names.iter().enumerate().all(|(i, name)| {
            let hidden = name.starts_with('.') && !(i == 0 && name == ".obsidian" && obsidian);
            !hidden && !name.contains(".vw-tmp-")
        })
    })
}

/// 手元が前回そろえたときから変わっているか（変わっていなければ、通信しない）
fn local_changed(config: &SyncConfig, dir: &StateDir) -> bool {
    let Ok(state) = dir.load() else { return true };
    let (ctx_folder, id, scope) = (&config.path, config.id.as_str(), status::scope_of(config, &state));
    if config::check_marker(ctx_folder, id).is_err() {
        return true;
    }
    match scan::scan(ctx_folder, &state.files, scope) {
        Ok(local) => local_shas(&local) != state.base(),
        Err(_) => true,
    }
}

/// 周回のきっかけを持ち、1周回ずつ実行して、様子を書き出し、通知する
pub struct Runner {
    pub debounce: Debouncer,
    pub schedule: Schedule,
    pub notifier: Notifier,
    pub paused: bool,
    /// 前にログへ書いた停止理由（同じ理由を周回ごとに書き足さない）
    last_stop: Option<&'static str>,
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// 手元が変わっていなかった（自分の書き込みだった）ので、通信しなかった
    Skipped,
    Done,
    Failed,
}

impl Runner {
    pub fn new(now: Instant, pull_every: Duration, notifier: Notifier) -> Runner {
        Runner { debounce: Debouncer::default(), schedule: Schedule::new(now, pull_every), notifier, paused: false, last_stop: None }
    }

    pub fn next_job(&mut self, now: Instant) -> Option<Job> {
        if let Some(job) = self.schedule.due(now) {
            self.debounce.clear();
            return Some(job);
        }
        if self.debounce.due(now) {
            self.debounce.clear();
            return Some(Job::Changes);
        }
        None
    }

    /// 1周回。ctx が作れなかった（ログインしていない、など）ときも、状態と通知を更新する
    pub fn run(&mut self, job: Job, now: Instant, config: &SyncConfig, dir: &StateDir, ctx: Result<Ctx>) -> Outcome {
        if job == Job::Changes && !local_changed(config, dir) {
            return Outcome::Skipped;
        }
        let result = (|| -> Result<Report> {
            let _lock = Lock::take(dir.lock_path(), Duration::from_secs(60))?;
            let mut ctx = match ctx {
                Ok(ctx) => ctx,
                Err(e) => {
                    super::record_error(dir, &e)?;
                    return Err(e);
                }
            };
            if job == Job::Full {
                cycle_rescan(&mut ctx)
            } else {
                cycle(&mut ctx)
            }
        })();
        self.schedule.ran(now, job);
        let outcome = match &result {
            Ok(report) => {
                let quiet = report.uploaded.is_empty()
                    && report.downloaded.is_empty()
                    && report.merged.is_empty()
                    && report.conflicts.is_empty()
                    && report.moved.is_empty()
                    && report.deleted.is_empty()
                    && report.trashed.is_empty();
                // 何も起きなかった定期の取り込みは書かない（ログが増え続けないように。全体の読み直しは5分に1回なので書く）
                if !(quiet && job == Job::Pull) {
                    log(&format!(
                        "cycle job={} up={} down={} merged={} conflicts={} moved={} deleted={} trashed={} held={}",
                        job.code(),
                        report.uploaded.len(),
                        report.downloaded.len(),
                        report.merged.len(),
                        report.conflicts.len(),
                        report.moved.len(),
                        report.deleted.len(),
                        report.trashed.len(),
                        report.held.len()
                    ));
                }
                for (note, _, _) in &report.conflicts {
                    log(&format!("conflict path=#{}", path_hash(note)));
                }
                Outcome::Done
            }
            Err(e) => {
                log(&format!("error job={} ref=#{}", job.code(), path_hash(e)));
                Outcome::Failed
            }
        };
        self.publish(now, config, dir);
        outcome
    }

    /// status.json を書き、新しく起きたことを知らせる
    pub fn publish(&mut self, now: Instant, config: &SyncConfig, dir: &StateDir) {
        self.publish_with(now, config, dir, false);
    }

    fn publish_with(&mut self, now: Instant, config: &SyncConfig, dir: &StateDir, starting: bool) {
        let Ok(state) = dir.load() else { return };
        let daemon = if self.paused { Daemon::Paused } else { Daemon::Running };
        let file = status::build(config, dir, &state, daemon);
        if file.stop_reason != self.last_stop {
            log(&format!("stopped reason={}", file.stop_reason.unwrap_or("none")));
            self.last_stop = file.stop_reason;
        }
        if let Err(e) = status::publish(dir, &file) {
            log(&format!("status-failed ref=#{}", path_hash(&e)));
        }
        let snapshot = status::snapshot(&state, &file);
        if starting {
            self.notifier.prime(now, snapshot);
        } else {
            self.notifier.observe(now, snapshot);
        }
    }
}

/// rootlore sync run
pub fn run() -> Result<()> {
    loop {
        match run_folder() {
            // Windows: 新しいフォルダで始め直す（ロックと監視は run_folder を抜けたときに外れている）
            Err(e) if cfg!(windows) && e == FOLDER_CHANGED => log("restart"),
            other => return other,
        }
    }
}

fn run_folder() -> Result<()> {
    let Some(mut config) = config::load()? else {
        // 自動起動から呼ばれても、起こし直させない（正常終了）
        log("not-configured");
        eprintln!("{NOT_STARTED}");
        return Ok(());
    };
    let dir = open_dir(&config)?;
    // 少し待つ: sync status などの生存確認は、ロックを一瞬だけ取って確かめる（その瞬間に起動しても締め出されない）
    let _daemon = match Lock::take(dir.root.join(DAEMON_LOCK), Duration::from_secs(3)) {
        Ok(lock) => lock,
        Err(_) => {
            log("already-running");
            // 異常終了にする。launchd から起こされたときは、手で動かしている常駐が終わったあとに引き継げる（KeepAlive は異常終了で起こし直す）
            return Err("同期はもう動いています（rootlore sync status）".into());
        }
    };
    // rootlore sync install / uninstall が、動いている常駐を止めるのに使う（Windows。macOS は launchd が止める）
    #[cfg(windows)]
    let _ = crate::write_private(&dir.root.join(super::windows_run::PID_FILE), std::process::id().to_string().as_bytes())
        .map_err(|e| log(&format!("pid-failed ref=#{}", path_hash(&e))));
    keep_log_small();
    let (tx, rx) = mpsc::channel::<notify::Result<notify::Event>>();
    // 送り口を1つ手元に残す（監視を始められなくても、受け口が待たずに戻り続けないように）
    let mut watcher = watch(&config.path, tx.clone());
    log(&format!("start version={} watch={} pull={}s", env!("CARGO_PKG_VERSION"), watcher.is_some(), pull_every(&config).as_secs()));
    let mut runner = Runner::new(Instant::now(), pull_every(&config), Notifier::new(alert::os_sink()));
    runner.paused = status::paused_by_user(&dir);
    runner.publish_with(Instant::now(), &config, &dir, true);
    loop {
        match rx.recv_timeout(Duration::from_millis(500)) {
            Ok(Ok(event)) => {
                if relevant(&config.path, &event, config.obsidian) {
                    runner.debounce.push(Instant::now());
                }
            }
            Ok(Err(e)) => log(&format!("watch-error ref=#{}", path_hash(&e.to_string()))),
            Err(_) => {}
        }
        let now = Instant::now();
        runner.notifier.flush(now);
        let paused = status::paused_by_user(&dir);
        if paused != runner.paused {
            runner.paused = paused;
            log(if paused { "paused" } else { "resumed" });
            if !paused {
                runner.schedule.soon(now);
            }
            runner.publish(now, &config, &dir);
        }
        if paused {
            runner.debounce.clear();
            continue;
        }
        let Some(job) = runner.next_job(now) else { continue };
        // 設定は周回ごとに読み直す（.obsidian/ の切り替えや間隔の変更を、起こし直さずに使う）
        match config::load()? {
            None => {
                log("sync-removed");
                return Ok(());
            }
            Some(fresh) if fresh.id != config.id || fresh.path != config.path => {
                // 見張るフォルダが変わった。異常終了として終わり、launchd に起こし直してもらう（Windows は run が始め直す）
                log("folder-changed");
                return Err(FOLDER_CHANGED.into());
            }
            Some(fresh) => {
                runner.schedule.pull_every = pull_every(&fresh);
                config = fresh;
            }
        }
        let ctx = StateDir::open(dir.root.clone()).and_then(|d| context(&config, d));
        keep_log_small();
        runner.run(job, now, &config, &dir, ctx);
        // 監視を始められなかった（フォルダがまだない、など）ときは、全体の読み直しのたびに張り直す
        if watcher.is_none() && job == Job::Full {
            watcher = watch(&config.path, tx.clone());
            if watcher.is_some() {
                log("watch-started");
            }
        }
    }
}

/// ログを小さく保つ。移せなくても同期は続ける（失敗はログに残す）
fn keep_log_small() {
    match launchd::keep_log_small() {
        Ok(true) => log("log-rotated"),
        Ok(false) => {}
        Err(e) => log(&format!("log-rotate-failed ref=#{}", path_hash(&e.to_string()))),
    }
}

/// 同期フォルダの監視を始める。始められなければ、定期の周回だけで続ける
fn watch(folder: &Path, tx: mpsc::Sender<notify::Result<notify::Event>>) -> Option<notify::RecommendedWatcher> {
    use notify::Watcher;
    let mut watcher = match notify::recommended_watcher(move |event| {
        let _ = tx.send(event);
    }) {
        Ok(w) => w,
        Err(e) => {
            log(&format!("watch-failed ref=#{}", path_hash(&e.to_string())));
            return None;
        }
    };
    if let Err(e) = watcher.watch(folder, notify::RecursiveMode::Recursive) {
        log(&format!("watch-failed ref=#{}", path_hash(&e.to_string())));
        return None;
    }
    Some(watcher)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn at(t0: Instant, ms: u64) -> Instant {
        t0 + Duration::from_millis(ms)
    }

    #[test]
    fn changes_are_sent_after_two_quiet_seconds_or_ten_seconds_at_most() {
        let t0 = Instant::now();
        let mut d = Debouncer::default();
        assert!(!d.due(t0));
        d.push(t0);
        assert!(!d.due(at(t0, 1_999)));
        assert!(d.due(at(t0, 2_000)));
        // 1秒ごとに変わり続けても、最初の変更から10秒で送る
        let mut d = Debouncer::default();
        for s in 0..10 {
            d.push(at(t0, s * 1_000));
            assert!(!d.due(at(t0, s * 1_000 + 999)), "{s}");
        }
        assert!(d.due(at(t0, 10_000)));
        d.clear();
        assert!(!d.due(at(t0, 60_000)));
    }

    #[test]
    fn the_schedule_reads_everything_first_then_pulls_every_interval_and_rereads_every_five_minutes() {
        let t0 = Instant::now();
        let mut s = Schedule::new(t0, Duration::from_secs(60));
        assert_eq!(s.due(t0), Some(Job::Full));
        s.ran(t0, Job::Full);
        assert_eq!(s.due(at(t0, 59_000)), None);
        assert_eq!(s.due(at(t0, 60_000)), Some(Job::Pull));
        // 変更の周回も取り込みを含むので、次の取り込みは先に延びる
        s.ran(at(t0, 50_000), Job::Changes);
        assert_eq!(s.due(at(t0, 100_000)), None);
        assert_eq!(s.due(at(t0, 110_000)), Some(Job::Pull));
        let mut t = 110_000;
        while t < 300_000 {
            s.ran(at(t0, t), Job::Pull);
            t += 60_000;
        }
        assert_eq!(s.due(at(t0, 300_000)), Some(Job::Full));
        s.soon(at(t0, 1_000));
        s.ran(at(t0, 300_000), Job::Full);
        assert_eq!(s.due(at(t0, 301_000)), None);
    }

    #[test]
    fn the_pull_interval_is_sixty_seconds_by_default_and_never_below_thirty() {
        let mut c = SyncConfig { id: "x".into(), path: PathBuf::from("/v"), owner: "o".into(), repo: "r".into(), branch: "main".into(), obsidian: false, allow_public: false, interval: None };
        assert_eq!(pull_every(&c), Duration::from_secs(60));
        c.interval = Some(10);
        assert_eq!(pull_every(&c), Duration::from_secs(30));
        c.interval = Some(120);
        assert_eq!(pull_every(&c), Duration::from_secs(120));
    }

    #[test]
    fn a_scheduled_round_wins_over_waiting_changes_and_takes_them_along() {
        let t0 = Instant::now();
        let mut r = Runner::new(t0, Duration::from_secs(60), Notifier::new(Box::new(|_| {})));
        r.debounce.push(t0);
        assert_eq!(r.next_job(at(t0, 3_000)), Some(Job::Full));
        r.schedule.ran(at(t0, 3_000), Job::Full);
        assert_eq!(r.next_job(at(t0, 3_000)), None);
        r.debounce.push(at(t0, 4_000));
        assert_eq!(r.next_job(at(t0, 5_000)), None);
        assert_eq!(r.next_job(at(t0, 6_000)), Some(Job::Changes));
    }

    #[test]
    fn temporary_files_hidden_files_and_reads_do_not_start_a_round() {
        use notify::event::{AccessKind, CreateKind, EventKind, ModifyKind};
        let folder = Path::new("/v");
        let ev = |kind: EventKind, p: &str| notify::Event { kind, paths: vec![PathBuf::from(p)], attrs: Default::default() };
        let modify = EventKind::Modify(ModifyKind::Any);
        assert!(relevant(folder, &ev(modify, "/v/日記/a.md"), false));
        assert!(relevant(folder, &ev(EventKind::Create(CreateKind::Folder), "/v/新しいフォルダ"), false));
        assert!(!relevant(folder, &ev(modify, "/v/日記/.a.md.vw-tmp-abc123"), false));
        assert!(!relevant(folder, &ev(modify, "/v/.trash/a.md"), false));
        assert!(!relevant(folder, &ev(modify, "/v/.rootlore-sync"), false));
        assert!(!relevant(folder, &ev(modify, "/v/.obsidian/app.json"), false));
        assert!(relevant(folder, &ev(modify, "/v/.obsidian/app.json"), true));
        assert!(!relevant(folder, &ev(EventKind::Access(AccessKind::Any), "/v/a.md"), false));
    }

    #[test]
    fn log_paths_are_hashed() {
        let h = path_hash("日記/秘密の計画.md");
        assert_eq!(h.len(), 12);
        assert_eq!(h, path_hash("日記/秘密の計画.md"));
        assert_ne!(h, path_hash("日記/別.md"));
    }
}
