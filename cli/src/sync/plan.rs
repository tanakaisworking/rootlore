// 1周回の計画。前回そろえた版（base）・手元・GitHub の3つの SHA から、パスごとにやることを決める純関数。
// 通信もファイル操作もしない（テストはここに集める）。実行は apply.rs、書く直前の確認もそこで行う。

use std::collections::{BTreeMap, BTreeSet};

/// パス -> blob SHA
pub type Shas = BTreeMap<String, String>;

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    /// 手元と GitHub が同じ。その版を base にする（初回の「一致」と、途中で止まったあとの後片付け）
    Record { path: String, sha: String },
    /// 両方で消えた。記録から外す
    Forget { path: String },
    /// 手元の変更を送る。remote は GitHub の今の版（まだなければ None）。送るときの baseSha になる
    Upload { path: String, local: String, remote: Option<String> },
    /// GitHub の版を手元に書く。手元が local（None は「ファイルがない」）のままのときだけ書く
    Download { path: String, remote: String, local: Option<String> },
    /// 両方が変わった。base（初回は None）を共通の祖先にして3方向でまとめる
    Merge { path: String, base: Option<String>, local: String, remote: String },
    /// GitHub で消えて、手元は base のまま。手元を退避して消す
    TrashLocal { path: String, local: String },
    /// 手元で消えて、GitHub は base のまま。削除の送信はまだしない（次の段階）ので、そのまま待つ
    HoldLocalDelete { path: String },
    /// 大文字小文字だけが違うパスが重なる。Mac や Windows では同じファイルになるので、触らない
    HoldCaseClash { path: String },
}

/// base・手元・GitHub から、パスごとのやることを決める。パスの順に並ぶ
pub fn plan(base: &Shas, local: &Shas, remote: &Shas) -> Vec<Action> {
    let paths: BTreeSet<&String> = base.keys().chain(local.keys()).chain(remote.keys()).collect();
    let clashes = case_clashes(paths.iter().copied());
    let mut actions = vec![];
    for path in paths {
        if clashes.contains(path.as_str()) {
            actions.push(Action::HoldCaseClash { path: path.clone() });
            continue;
        }
        if let Some(action) = decide(path, base.get(path), local.get(path), remote.get(path)) {
            actions.push(action);
        }
    }
    actions
}

fn decide(path: &str, b: Option<&String>, l: Option<&String>, r: Option<&String>) -> Option<Action> {
    let path = path.to_string();
    let some = |s: Option<&String>| s.cloned();
    // 手元と GitHub が同じなら、どちらにも送らない
    if l == r {
        return match (l, b) {
            (Some(sha), _) if b != l => Some(Action::Record { path, sha: sha.clone() }),
            (None, Some(_)) => Some(Action::Forget { path }),
            _ => None,
        };
    }
    let local_changed = l != b;
    let remote_changed = r != b;
    match (local_changed, remote_changed) {
        // l != r なので、少なくとも片方は変わっている
        (false, false) => None,
        // GitHub だけが変わった
        (false, true) => match (r, l) {
            (Some(r), _) => Some(Action::Download { path, remote: r.clone(), local: some(l) }),
            (None, Some(l)) => Some(Action::TrashLocal { path, local: l.clone() }),
            (None, None) => None,
        },
        // 手元だけが変わった
        (true, false) => match l {
            Some(l) => Some(Action::Upload { path, local: l.clone(), remote: some(r) }),
            None => Some(Action::HoldLocalDelete { path }),
        },
        // 両方が変わった（l != r）。消すより編集を残す
        (true, true) => match (l, r) {
            (Some(l), Some(r)) => Some(Action::Merge { path, base: some(b), local: l.clone(), remote: r.clone() }),
            // GitHub で消えたが手元で直した: 新しいノートとして送り直す
            (Some(l), None) => Some(Action::Upload { path, local: l.clone(), remote: None }),
            // 手元で消したが GitHub で直された: GitHub の版を戻す
            (None, Some(r)) => Some(Action::Download { path, remote: r.clone(), local: None }),
            (None, None) => None,
        },
    }
}

/// 大文字小文字を無視すると、ほかのパス（ファイルかフォルダ）と重なるパス
fn case_clashes<'a>(paths: impl Iterator<Item = &'a String>) -> BTreeSet<String> {
    let mut groups: BTreeMap<String, BTreeSet<&'a String>> = BTreeMap::new();
    let mut dirs: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let all: Vec<&String> = paths.collect();
    for path in &all {
        groups.entry(path.to_lowercase()).or_default().insert(*path);
        for (i, _) in path.match_indices('/') {
            dirs.entry(path[..i].to_lowercase()).or_default().insert(path[..i].to_string());
        }
    }
    let mut out = BTreeSet::new();
    for (lower, group) in &groups {
        // 同じ名前の別の書き方、またはファイルと同じ名前のフォルダ（A.md と a.md/x.md）
        if group.len() > 1 || dirs.contains_key(lower) {
            out.extend(group.iter().map(|p| p.to_string()));
        }
    }
    for path in &all {
        let clash_dir = path.match_indices('/').any(|(i, _)| {
            let lower = path[..i].to_lowercase();
            dirs.get(&lower).is_some_and(|spellings| spellings.len() > 1) || groups.contains_key(&lower)
        });
        if clash_dir {
            out.insert(path.to_string());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shas(entries: &[(&str, &str)]) -> Shas {
        entries.iter().map(|(p, s)| (p.to_string(), s.to_string())).collect()
    }

    /// 1つのパスについて、(base, 手元, GitHub) -> やること
    #[test]
    fn one_path_table() {
        let p = "n.md";
        let o = |s: &str| Some(s.to_string());
        let cases: Vec<(&str, Option<&str>, Option<&str>, Option<&str>, Option<Action>)> = vec![
            ("変化なし", Some("b"), Some("b"), Some("b"), None),
            ("何もない", None, None, None, None),
            ("手元のみ（新規）", None, Some("l"), None, Some(Action::Upload { path: p.into(), local: "l".into(), remote: None })),
            ("GitHub のみ（新規）", None, None, Some("r"), Some(Action::Download { path: p.into(), remote: "r".into(), local: None })),
            ("初回で一致", None, Some("x"), Some("x"), Some(Action::Record { path: p.into(), sha: "x".into() })),
            ("初回で食い違い", None, Some("l"), Some("r"), Some(Action::Merge { path: p.into(), base: None, local: "l".into(), remote: "r".into() })),
            ("手元だけ編集", Some("b"), Some("l"), Some("b"), Some(Action::Upload { path: p.into(), local: "l".into(), remote: o("b") })),
            ("GitHub だけ編集", Some("b"), Some("b"), Some("r"), Some(Action::Download { path: p.into(), remote: "r".into(), local: o("b") })),
            ("両方編集", Some("b"), Some("l"), Some("r"), Some(Action::Merge { path: p.into(), base: o("b"), local: "l".into(), remote: "r".into() })),
            ("両方が同じ編集（送ったが返事が来なかった後など）", Some("b"), Some("x"), Some("x"), Some(Action::Record { path: p.into(), sha: "x".into() })),
            ("GitHub で削除、手元はそのまま", Some("b"), Some("b"), None, Some(Action::TrashLocal { path: p.into(), local: "b".into() })),
            ("GitHub で削除、手元は編集", Some("b"), Some("l"), None, Some(Action::Upload { path: p.into(), local: "l".into(), remote: None })),
            ("手元で削除、GitHub はそのまま", Some("b"), None, Some("b"), Some(Action::HoldLocalDelete { path: p.into() })),
            ("手元で削除、GitHub は編集", Some("b"), None, Some("r"), Some(Action::Download { path: p.into(), remote: "r".into(), local: None })),
            ("両方で削除", Some("b"), None, None, Some(Action::Forget { path: p.into() })),
        ];
        for (name, b, l, r, want) in cases {
            let one = |s: Option<&str>| s.map(|s| shas(&[(p, s)])).unwrap_or_default();
            let got = plan(&one(b), &one(l), &one(r));
            assert_eq!(got, want.into_iter().collect::<Vec<_>>(), "{name}");
        }
    }

    #[test]
    fn offline_edits_then_return_is_one_merge_from_the_last_synced_version() {
        // オフラインで3回編集しても、手元は最後の版の SHA が1つあるだけ。base は最後にそろえた版のまま
        let base = shas(&[("日記.md", "v0")]);
        let mut local = base.clone();
        for edit in ["e1", "e2", "e3"] {
            local.insert("日記.md".into(), edit.into());
        }
        let remote = shas(&[("日記.md", "g1")]);
        assert_eq!(
            plan(&base, &local, &remote),
            vec![Action::Merge { path: "日記.md".into(), base: Some("v0".into()), local: "e3".into(), remote: "g1".into() }]
        );
    }

    #[test]
    fn resuming_after_a_crash_settles_without_sending_again() {
        // 送ったあと、記録を残す前に止まった: 手元と GitHub が同じで base が古い -> 記録するだけ
        let base = shas(&[("a.md", "old"), ("b.md", "old")]);
        let local = shas(&[("a.md", "new"), ("b.md", "old2")]);
        let remote = shas(&[("a.md", "new"), ("b.md", "old")]);
        assert_eq!(
            plan(&base, &local, &remote),
            vec![
                Action::Record { path: "a.md".into(), sha: "new".into() },
                // 送る前に止まった分は、次の周回で送る
                Action::Upload { path: "b.md".into(), local: "old2".into(), remote: Some("old".into()) },
            ]
        );
    }

    #[test]
    fn case_only_differences_are_held() {
        let base = Shas::new();
        let local = shas(&[("Note.md", "l"), ("ok.md", "x"), ("Dir/a.md", "d")]);
        let remote = shas(&[("note.md", "r"), ("ok.md", "x"), ("dir/b.md", "e")]);
        let got = plan(&base, &local, &remote);
        assert!(got.contains(&Action::HoldCaseClash { path: "Note.md".into() }), "{got:?}");
        assert!(got.contains(&Action::HoldCaseClash { path: "note.md".into() }), "{got:?}");
        assert!(got.contains(&Action::HoldCaseClash { path: "Dir/a.md".into() }), "{got:?}");
        assert!(got.contains(&Action::HoldCaseClash { path: "dir/b.md".into() }), "{got:?}");
        assert!(got.contains(&Action::Record { path: "ok.md".into(), sha: "x".into() }), "{got:?}");
        // ファイルと、大文字小文字だけ違うフォルダ
        let got = plan(&Shas::new(), &shas(&[("A.md", "1")]), &shas(&[("a.md/x.md", "2")]));
        assert_eq!(got.len(), 2);
        assert!(got.iter().all(|a| matches!(a, Action::HoldCaseClash { .. })), "{got:?}");
    }
}
