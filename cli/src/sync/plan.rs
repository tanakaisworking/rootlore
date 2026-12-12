// 1周回の計画。前回そろえた版（base）・手元・GitHub の3つの SHA から、パスごとにやることを決める純関数。
// 通信もファイル操作もしない（テストはここに集める）。実行は apply.rs、書く直前の確認もそこで行う。
// 手元の削除は、名前の変更（消えたパスと新しいパスの SHA が同じ）を先に見分け、残りを一括削除の守り（settle_deletes）に通す。

use std::collections::{BTreeMap, BTreeSet};

use super::apply::copy_original;

/// パス -> blob SHA
pub type Shas = BTreeMap<String, String>;

/** 1周回で送ってよい削除の数。これを超える（または同期中のファイルの 10% を超える）と、削除を止めて確認を待つ。食い違いの写しは数えない */
pub const MAX_DELETES: usize = 20;
/** この数までの削除は、10% の決まりでは止めない（小さい Vault で1〜2件消すたびに止まらないように） */
pub const FEW_DELETES: usize = 3;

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
    /// 手元で消えて、GitHub は base（sha）のまま。GitHub でも消す（GitHub が sha のままのときだけ消える）
    DeleteRemote { path: String, sha: String },
    /// 手元で名前が変わった（同じ周回で消えたパスと新しいパスの SHA が同じ）。GitHub でも移す
    Move { from: String, to: String, sha: String },
    /// 手元で消えたが、一括削除の守りで止めている（rootlore sync confirm-deletes / restore を待つ）
    HoldLocalDelete { path: String },
    /// 大文字小文字だけが違うパスが重なる。Mac や Windows では同じファイルになるので、触らない
    HoldCaseClash { path: String },
    /// この OS では作れない名前（Windows の末尾の空白など）。手元に書けないので、触らない
    HoldUnstorable { path: String },
}

/// 止めている手元の削除をどうするか（rootlore sync confirm-deletes / restore）
#[derive(Debug, Clone, PartialEq, Default)]
pub enum Decision {
    #[default]
    Normal,
    /// 止めていた削除（このパス）を送る
    Confirm(BTreeSet<String>),
    /// 止めていた削除（このパス）を取り消し、GitHub の版を手元に戻す
    Restore(BTreeSet<String>),
}

/// base・手元・GitHub から、パスごとのやることを決める。パスの順に並ぶ（名前の変更は、元のパスの位置）
pub fn plan(base: &Shas, local: &Shas, remote: &Shas) -> Vec<Action> {
    plan_for(base, local, remote, crate::local_name::storable_here)
}

/// plan の本体。storable はこの OS で手元に置けるパスか（テストで Windows の決まりを渡せるように）
fn plan_for(base: &Shas, local: &Shas, remote: &Shas, storable: fn(&str) -> bool) -> Vec<Action> {
    let paths: BTreeSet<&String> = base.keys().chain(local.keys()).chain(remote.keys()).collect();
    // 置けないパスは、大文字小文字の重なりを数える前に外す（置けないものと重なって、置けるものまで止めない）
    let clashes = case_clashes(paths.iter().copied().filter(|p| storable(p)));
    let mut actions = vec![];
    for path in paths {
        if !storable(path) {
            actions.push(Action::HoldUnstorable { path: path.clone() });
            continue;
        }
        if clashes.contains(path.as_str()) {
            actions.push(Action::HoldCaseClash { path: path.clone() });
            continue;
        }
        if let Some(action) = decide(path, base.get(path), local.get(path), remote.get(path)) {
            actions.push(action);
        }
    }
    pair_renames(base, actions)
}

/// 手元で消えたパスと、手元に新しくできたパス（GitHub にもまだない）の SHA が同じなら、名前の変更にする。
/// 同じ中身が複数あるときは、パスの順に組にする（どの組でも、できあがる GitHub の中身は同じ）
fn pair_renames(base: &Shas, actions: Vec<Action>) -> Vec<Action> {
    let mut gone: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut born: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for action in &actions {
        match action {
            Action::DeleteRemote { path, sha } => gone.entry(sha).or_default().push(path),
            Action::Upload { path, local, remote: None } if !base.contains_key(path) => born.entry(local).or_default().push(path),
            _ => {}
        }
    }
    let mut moves: BTreeMap<String, String> = BTreeMap::new();
    for (sha, froms) in &gone {
        if let Some(tos) = born.get(sha) {
            for (from, to) in froms.iter().zip(tos) {
                moves.insert(from.to_string(), to.to_string());
            }
        }
    }
    let targets: BTreeSet<String> = moves.values().cloned().collect();
    actions
        .into_iter()
        .filter_map(|action| match action {
            Action::DeleteRemote { path, sha } if moves.contains_key(&path) => Some(Action::Move { to: moves[&path].clone(), from: path, sha }),
            Action::Upload { path, .. } if targets.contains(&path) => None,
            other => Some(other),
        })
        .collect()
}

/// 1周回の削除が多すぎるか。deletes は食い違いの写しを除いた削除、copies は食い違いの写しの削除、synced は同期中のファイルの数。
/// 同期中のファイルが全部消える、20 件超、または 4 件以上で同期中の 10% 超なら止める
pub fn too_many_deletes(deletes: usize, copies: usize, synced: usize) -> bool {
    empties(deletes + copies, synced) || deletes > MAX_DELETES || (deletes > FEW_DELETES && deletes * 10 > synced)
}

/// この削除で、同期中のファイルが1つも残らないか（食い違いの写しの削除も含めて数える）
fn empties(deletes: usize, synced: usize) -> bool {
    deletes > 0 && deletes >= synced
}

/// 手元の削除を、送る・止める・取り消す（GitHub の版を戻す）に分ける。synced は同期中のファイルの数、
/// paused は前の周回から止めている削除。返り値の2つ目は、このあと止めておく削除（なければ None）。
/// 止めている間に増えた削除も、確認があるまで送らない。名前の変更は削除に数えない。
/// 食い違いの写し（a.conflicted-20261104-153000.md など）の削除は、食い違いを片付けるふつうの操作なので数えず、止めずに送る（全部消えるときだけは止める）
pub fn settle_deletes(actions: Vec<Action>, synced: usize, paused: Option<&BTreeSet<String>>, decision: &Decision) -> (Vec<Action>, Option<BTreeSet<String>>) {
    let is_copy = |path: &str| copy_original(path).is_some();
    let (copies, deletes) = actions.iter().fold((0, 0), |(c, d), a| match a {
        Action::DeleteRemote { path, .. } if is_copy(path) => (c + 1, d),
        Action::DeleteRemote { .. } => (c, d + 1),
        _ => (c, d),
    });
    let all_gone = empties(deletes + copies, synced);
    let hold_all = paused.is_some() || too_many_deletes(deletes, copies, synced);
    let mut held = BTreeSet::new();
    let actions = actions
        .into_iter()
        .map(|action| {
            let Action::DeleteRemote { path, sha } = action else { return action };
            match decision {
                Decision::Confirm(chosen) if chosen.contains(&path) => Action::DeleteRemote { path, sha },
                Decision::Restore(chosen) if chosen.contains(&path) => Action::Download { path, remote: sha, local: None },
                _ if is_copy(&path) && !all_gone => Action::DeleteRemote { path, sha },
                Decision::Normal if !hold_all => Action::DeleteRemote { path, sha },
                _ => {
                    held.insert(path.clone());
                    Action::HoldLocalDelete { path }
                }
            }
        })
        .collect();
    (actions, (!held.is_empty()).then_some(held))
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
            // l != r なので、ここでは GitHub に base がある
            None => r.map(|r| Action::DeleteRemote { path, sha: r.clone() }),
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
            ("手元で削除、GitHub はそのまま", Some("b"), None, Some("b"), Some(Action::DeleteRemote { path: p.into(), sha: "b".into() })),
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
    fn renames_are_found_by_matching_shas_in_the_same_round() {
        let base = shas(&[("old.md", "s1"), ("dir/a.png", "s2"), ("dup1.md", "e"), ("dup2.md", "e"), ("gone.md", "s3")]);
        // old.md -> new.md、dir/ -> moved/（中のファイルごと）、同じ中身の2つは片方だけ名前を変えた、gone.md は消した
        let local = shas(&[("new.md", "s1"), ("moved/a.png", "s2"), ("dup2.md", "e"), ("dup3.md", "e"), ("fresh.md", "s4")]);
        let got = plan(&base, &local, &base);
        assert_eq!(
            got,
            vec![
                Action::Move { from: "dir/a.png".into(), to: "moved/a.png".into(), sha: "s2".into() },
                Action::Move { from: "dup1.md".into(), to: "dup3.md".into(), sha: "e".into() },
                Action::Upload { path: "fresh.md".into(), local: "s4".into(), remote: None },
                Action::DeleteRemote { path: "gone.md".into(), sha: "s3".into() },
                Action::Move { from: "old.md".into(), to: "new.md".into(), sha: "s1".into() },
            ]
        );
        // 移した先が GitHub にもうある、または GitHub で元が変わっていたら、名前の変更にしない
        let remote = shas(&[("old.md", "s1x")]);
        let got = plan(&shas(&[("old.md", "s1")]), &shas(&[("new.md", "s1")]), &remote);
        assert!(got.iter().all(|a| !matches!(a, Action::Move { .. })), "{got:?}");
        let got = plan(&shas(&[("old.md", "s1")]), &shas(&[("new.md", "s1")]), &shas(&[("old.md", "s1"), ("new.md", "s9")]));
        assert!(got.iter().all(|a| !matches!(a, Action::Move { .. })), "{got:?}");
    }

    #[test]
    fn mass_deletes_are_held_by_count_or_share() {
        // (消した数, 消した食い違いの写しの数, 同期中の数, 止めるか)
        let cases = [
            (1, 0, 100, false),
            (10, 0, 100, false),
            (11, 0, 100, true),
            (20, 1000, 1000 + 2000, false),
            (20, 0, 1000, false),
            (21, 0, 1000, true),
            (21, 0, 10_000, true),
            (0, 0, 0, false),
            // 小さい Vault: 3件までは 10% の決まりで止めない
            (1, 0, 5, false),
            (1, 0, 9, false),
            (2, 0, 9, false),
            (3, 0, 9, false),
            (4, 0, 9, true),
            (4, 0, 41, false),
            (4, 0, 39, true),
            // 食い違いの写しは数えない
            (0, 1, 5, false),
            (0, 1, 9, false),
            (0, 30, 100, false),
            (3, 2, 9, false),
            // 同期中のファイルが全部消えるときは、数が少なくても、写しだけでも止める
            (1, 0, 1, true),
            (2, 0, 2, true),
            (1, 1, 2, true),
            (0, 1, 1, true),
            (5, 0, 5, true),
        ];
        for (deletes, copies, synced, want) in cases {
            assert_eq!(too_many_deletes(deletes, copies, synced), want, "{deletes}+{copies}/{synced}");
        }
    }

    #[test]
    fn deleting_a_conflict_copy_in_a_small_vault_is_sent() {
        let delete = |p: &str| Action::DeleteRemote { path: p.to_string(), sha: format!("s-{p}") };
        let copy = "メモ/a.conflicted-20261212-101500.md";
        let image = "画像/b.conflicted-20261212-101500.png";
        // 5件・9件の Vault で、食い違いの写しを1件消す
        for synced in [5, 9] {
            assert_eq!(settle_deletes(vec![delete(copy)], synced, None, &Decision::Normal), (vec![delete(copy)], None), "{synced}");
            assert_eq!(settle_deletes(vec![delete(image)], synced, None, &Decision::Normal), (vec![delete(image)], None), "{synced}");
        }
        // ふつうのノートを1件消すのも送る
        assert_eq!(settle_deletes(vec![delete("a.md")], 5, None, &Decision::Normal), (vec![delete("a.md")], None));
        // ほかの削除を止めている間も、写しの削除は送る（止めるのはほかの削除だけ）
        let paused: BTreeSet<String> = ["x.md".to_string()].into();
        let (got, held) = settle_deletes(vec![delete("x.md"), delete(copy)], 9, Some(&paused), &Decision::Normal);
        assert_eq!(got, vec![Action::HoldLocalDelete { path: "x.md".into() }, delete(copy)]);
        assert_eq!(held, Some(paused));
        // 大量の削除は、写しが混ざっていても止める
        let mut many: Vec<Action> = (0..5).map(|i| delete(&format!("n{i}.md"))).collect();
        many.push(delete(copy));
        let (got, held) = settle_deletes(many, 20, None, &Decision::Normal);
        assert_eq!(held.map(|h| h.len()), Some(5));
        assert!(got.contains(&delete(copy)), "{got:?}");
        // 全部消えるときは、写しも含めて1件も送らない
        let (got, held) = settle_deletes(vec![delete("a.md"), delete(copy)], 2, None, &Decision::Normal);
        assert!(got.iter().all(|a| matches!(a, Action::HoldLocalDelete { .. })), "{got:?}");
        assert_eq!(held.map(|h| h.len()), Some(2));
        let (got, _) = settle_deletes(vec![delete("a.md")], 1, None, &Decision::Normal);
        assert_eq!(got, vec![Action::HoldLocalDelete { path: "a.md".into() }]);
        // 「.conflicted-」を含むだけのふつうの名前は写しではない
        let (got, _) = settle_deletes((0..4).map(|i| delete(&format!("x.conflicted-notes{i}.md"))).collect(), 9, None, &Decision::Normal);
        assert!(got.iter().all(|a| matches!(a, Action::HoldLocalDelete { .. })), "{got:?}");
    }

    #[test]
    fn deletes_are_sent_held_confirmed_or_restored() {
        let deletes = |paths: &[&str]| paths.iter().map(|p| Action::DeleteRemote { path: p.to_string(), sha: format!("s-{p}") }).collect::<Vec<_>>();
        let set = |paths: &[&str]| paths.iter().map(|p| p.to_string()).collect::<BTreeSet<_>>();
        // 少なければ送る
        let (got, paused) = settle_deletes(deletes(&["a.md"]), 100, None, &Decision::Normal);
        assert_eq!((got, paused), (deletes(&["a.md"]), None));
        // 多すぎれば全部止める（1件も送らない）
        let many: Vec<String> = (0..21).map(|i| format!("n{i:02}.md")).collect();
        let many: Vec<&str> = many.iter().map(String::as_str).collect();
        let (got, paused) = settle_deletes(deletes(&many), 1000, None, &Decision::Normal);
        assert!(got.iter().all(|a| matches!(a, Action::HoldLocalDelete { .. })), "{got:?}");
        assert_eq!(paused, Some(set(&many)));
        // 止めている間は、少なくても送らない
        let (got, paused) = settle_deletes(deletes(&["a.md"]), 100, Some(&set(&["x.md"])), &Decision::Normal);
        assert_eq!(got, vec![Action::HoldLocalDelete { path: "a.md".into() }]);
        assert_eq!(paused, Some(set(&["a.md"])));
        // 手元に戻されて削除がなくなれば、止めるものもない
        assert_eq!(settle_deletes(vec![], 100, Some(&set(&["x.md"])), &Decision::Normal).1, None);
        // confirm-deletes: 止めていたものだけ送り、あとから増えたものは止めたまま
        let (got, paused) = settle_deletes(deletes(&["a.md", "b.md"]), 3, Some(&set(&["a.md"])), &Decision::Confirm(set(&["a.md"])));
        assert_eq!(got, vec![Action::DeleteRemote { path: "a.md".into(), sha: "s-a.md".into() }, Action::HoldLocalDelete { path: "b.md".into() }]);
        assert_eq!(paused, Some(set(&["b.md"])));
        // restore: GitHub の版を手元に戻す
        let (got, paused) = settle_deletes(deletes(&["a.md"]), 3, Some(&set(&["a.md"])), &Decision::Restore(set(&["a.md"])));
        assert_eq!(got, vec![Action::Download { path: "a.md".into(), remote: "s-a.md".into(), local: None }]);
        assert_eq!(paused, None);
        // 名前の変更は数えない
        let moves = vec![Action::Move { from: "a.md".into(), to: "b.md".into(), sha: "s".into() }; 30];
        assert_eq!(settle_deletes(moves.clone(), 30, None, &Decision::Normal), (moves, None));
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

    /// Windows で作れない名前は、そのパスだけ触らない。ほかのパスと、それと大文字小文字だけ違うパスはそろえる
    #[test]
    fn names_windows_cannot_store_are_held() {
        let windows = crate::local_name::windows_path_ok;
        let remote = shas(&[("Folder /a.md", "1"), ("folder/b.md", "2"), ("CON.md", "3"), ("ok.md", "4")]);
        let got = plan_for(&Shas::new(), &Shas::new(), &remote, windows);
        assert_eq!(
            got,
            vec![
                Action::HoldUnstorable { path: "CON.md".into() },
                Action::HoldUnstorable { path: "Folder /a.md".into() },
                Action::Download { path: "folder/b.md".into(), remote: "2".into(), local: None },
                Action::Download { path: "ok.md".into(), remote: "4".into(), local: None },
            ]
        );
        // Mac と Linux の決まり（すべて置ける）では、これまでどおりそろえる
        let got = plan_for(&Shas::new(), &Shas::new(), &remote, |_| true);
        assert!(got.iter().all(|a| matches!(a, Action::Download { .. })), "{got:?}");
    }
}
