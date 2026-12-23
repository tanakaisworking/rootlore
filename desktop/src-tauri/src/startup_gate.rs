//! Windows の起動の順番待ち。起動の途中で rootlore:// のリンクを開いても、失わないようにする。
//!
//! Windows では、リンクを開くたびに新しいプロセスができ、single-instance プラグインが動いているアプリにリンクを渡して終わる。
//! 渡せるのはアプリのメインスレッドが動いている間だけで、プラグインは10秒で諦め、リンクは失われる。
//! 起動の途中は、WebView2 の準備でメインスレッドが10秒以上止まることがある（初回の起動で34秒を計測した）。
//! そこで、どのプロセスも最初にここを通り、前のプロセスが起動を終えるまで、リンクを持ったまま待つ。
//! 前のプロセスが起動の途中で落ちたときは、Windows が順番を返すので、待っていたプロセスがアプリとして起動してリンクを開く。
use std::time::Duration;

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0};
use windows_sys::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject};

/// scripts/smoke-windows-desktop.ps1 も、起動の途中かどうかをこの名前で見分ける
const NAME: &str = "jp.hibachi.rootlore-starting";
/// 前のプロセスが起動の途中で固まったままなら、これ以上は待たずに進む（見えないプロセスを残し続けない）
const LIMIT: Duration = Duration::from_secs(300);

/// 起動の順番。取ったスレッド（メインスレッド）で drop すると、次のプロセスに渡る
pub struct StartupGate(HANDLE);

/// 順番が来るまで待つ。待ちきれないときと、Windows が順番を作れないときは None（待たずに進むのと同じ動きになる）
pub fn enter() -> Option<StartupGate> {
    enter_named(NAME, LIMIT)
}

fn enter_named(name: &str, limit: Duration) -> Option<StartupGate> {
    let name: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: name は NUL で終わり、呼び出しの間は生きている。handle は、ここか drop で1回だけ閉じる
    unsafe {
        // 最初のプロセスは、作るのと同時に順番を取る
        let handle = CreateMutexW(std::ptr::null(), 1, name.as_ptr());
        let exists = GetLastError() == ERROR_ALREADY_EXISTS;
        if handle.is_null() {
            return None;
        }
        if !exists {
            return Some(StartupGate(handle));
        }
        match WaitForSingleObject(handle, limit.as_millis() as u32) {
            WAIT_OBJECT_0 | WAIT_ABANDONED => Some(StartupGate(handle)),
            _ => {
                CloseHandle(handle);
                None
            }
        }
    }
}

impl Drop for StartupGate {
    fn drop(&mut self) {
        // SAFETY: handle は enter_named が作り、このスレッドが持っている
        unsafe {
            ReleaseMutex(self.0);
            CloseHandle(self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    const SHORT: Duration = Duration::from_millis(100);
    const LONG: Duration = Duration::from_secs(20);

    fn name(test: &str) -> String {
        format!("rootlore-test-{test}-{}", std::process::id())
    }

    #[test]
    fn the_next_one_waits_until_startup_finishes() {
        let name = name("waits");
        let first = enter_named(&name, SHORT).expect("first");
        let (sent, received) = mpsc::channel();
        let next = std::thread::spawn(move || {
            assert!(enter_named(&name, SHORT).is_none(), "startup has not finished");
            sent.send("still waiting").unwrap();
            let gate = enter_named(&name, LONG);
            sent.send("entered").unwrap();
            gate.is_some()
        });
        assert_eq!(received.recv_timeout(LONG), Ok("still waiting"));
        assert!(received.recv_timeout(SHORT).is_err());
        drop(first);
        assert_eq!(received.recv_timeout(LONG), Ok("entered"));
        assert!(next.join().unwrap());
    }

    #[test]
    fn the_next_one_enters_when_the_first_dies_while_starting() {
        let name = name("dies");
        // このスレッドの handle で名前を残し、持ち主のスレッドが返さずに終わった状態を作る
        let keep = enter_named(&name, SHORT).expect("keep");
        unsafe { ReleaseMutex(keep.0) };
        let held = name.clone();
        std::thread::spawn(move || std::mem::forget(enter_named(&held, LONG).expect("first"))).join().unwrap();
        let next = enter_named(&name, LONG);
        assert!(next.is_some());
        drop(next);
        unsafe { CloseHandle(keep.0) };
        std::mem::forget(keep);
    }
}
