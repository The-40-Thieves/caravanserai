//! The pre-push guard's overlap warning (THE-2035).

mod common;

use std::collections::BTreeMap;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use caravanserai_daemon::config::AgentGraphConfig;
use caravanserai_daemon::guard::{Binding, Update};
use caravanserai_daemon::overlap::{
    MAX_PATHS, Overlap, TouchedFile, card_touches, other_held, overlap, parse_touches,
    pushed_files, repo_key, report,
};
use caravanserai_daemon::store::{Pickup, Store};
use common::{B, temp_dir};

const ZERO: &str = "0000000000000000000000000000000000000000";

fn pickup(board: &str, card: &str, lease_epoch: i64, seq: i64) -> Pickup {
    Pickup {
        board: board.into(),
        card: card.into(),
        agent: format!("agent-{card}@cave"),
        session: "sess-a".into(),
        lease_epoch,
        seq,
        claimed_at: 100 + seq,
        released_at: None,
    }
}

fn binding(card: &str) -> Binding {
    Binding {
        board: B.into(),
        card: card.into(),
    }
}

fn touched(key: &str) -> TouchedFile {
    TouchedFile {
        repo_key: key.into(),
        repo_path: None,
    }
}

#[test]
fn a_repo_key_matches_agent_graphs() {
    assert_eq!(
        repo_key("E:\\Projects\\Cave\\", "Src/Main.rs"),
        "e:/projects/cave::src/main.rs"
    );
    assert_eq!(
        repo_key("/home/a//cave/", "a\\b.rs"),
        "/home/a/cave::a/b.rs"
    );
}

#[test]
fn only_a_full_successful_answer_is_read() {
    let ok = r#"{"ok":true,"data":{"card":"THE-2","files":[
        {"repo_key":"e:/cave::a.rs","repo_path":"a.rs"},
        {"repo_key":"e:/cave::b.rs"}]},"meta":{"truncated":false}}"#;
    assert_eq!(
        parse_touches(ok).unwrap(),
        vec![
            TouchedFile {
                repo_key: "e:/cave::a.rs".into(),
                repo_path: Some("a.rs".into())
            },
            touched("e:/cave::b.rs"),
        ]
    );

    let refused = r#"{"ok":false,"error":{"kind":"forbidden","message":"caller 'local' has no authorized registered roots"}}"#;
    let e = parse_touches(refused).unwrap_err();
    assert!(
        e.contains("forbidden") && e.contains("no authorized"),
        "{e}"
    );

    let cut = r#"{"ok":true,"data":{"files":[]},"meta":{"truncated":true}}"#;
    assert!(parse_touches(cut).unwrap_err().contains("only part"));

    assert!(parse_touches("not json").unwrap_err().contains("not JSON"));
    let keyless = r#"{"ok":true,"data":{"files":[{"repo_path":"a.rs"}]},"meta":{}}"#;
    assert!(parse_touches(keyless).unwrap_err().contains("repo_key"));
    let listless = r#"{"ok":true,"data":{},"meta":{}}"#;
    assert!(parse_touches(listless).unwrap_err().contains("file list"));
}

#[test]
fn the_other_cards_are_the_newest_unreleased_pickups_on_the_pushed_boards() {
    let s = Store::open_in_memory().unwrap();
    // The pushed card is not another card.
    s.record_pickup(&pickup(B, "THE-1", 1, 1)).unwrap();
    // A card picked up twice counts once, at its newest pickup.
    s.record_pickup(&pickup(B, "THE-2", 1, 2)).unwrap();
    s.record_pickup(&pickup(B, "THE-2", 2, 3)).unwrap();
    // A released card does not count, even when an older pickup was not.
    s.record_pickup(&pickup(B, "THE-3", 1, 4)).unwrap();
    s.record_pickup(&pickup(B, "THE-3", 2, 5)).unwrap();
    s.release(B, "THE-3", 2, 500).unwrap();
    // Another board's card does not count.
    s.record_pickup(&pickup("other-board", "THE-4", 1, 6))
        .unwrap();

    let others = other_held(&s, &[binding("THE-1")]).unwrap();
    let got: Vec<(&str, i64)> = others
        .iter()
        .map(|p| (p.card.as_str(), p.lease_epoch))
        .collect();
    assert_eq!(got, vec![("THE-2", 2)]);
}

#[test]
fn an_overlap_names_ten_paths_and_counts_the_rest() {
    let paths: Vec<String> = (0..12).map(|i| format!("src/f{i:02}.rs")).collect();
    let o = Overlap {
        board: B.into(),
        card: "THE-2".into(),
        agent: "codex@cave".into(),
        paths: paths.clone(),
    };
    let line = o.describe();
    assert!(
        line.contains("card THE-2") && line.contains("held by codex@cave"),
        "{line}"
    );
    assert!(line.contains(&paths[MAX_PATHS - 1]), "{line}");
    assert!(!line.contains(&paths[MAX_PATHS]), "{line}");
    assert!(line.ends_with(" and 2 more"), "{line}");

    let short = Overlap {
        paths: paths[..2].to_vec(),
        ..o
    };
    assert!(!short.describe().contains("more"));
}

#[test]
fn an_overlap_is_the_pushed_files_another_card_touched() {
    let pushed = BTreeMap::from([
        ("e:/cave::a.rs".to_owned(), "a.rs".to_owned()),
        ("e:/cave::b.rs".to_owned(), "B.rs".to_owned()),
    ]);
    let other = pickup(B, "THE-2", 1, 1);
    let files = [
        touched("e:/cave::b.rs"),
        touched("e:/cave::b.rs"),
        touched("e:/cave::z.rs"),
    ];
    let o = overlap(&pushed, &other, &files).unwrap();
    assert_eq!(o.paths, vec!["B.rs".to_owned()]);
    assert_eq!(o.agent, other.agent);
    assert!(overlap(&pushed, &other, &[touched("e:/cave::z.rs")]).is_none());
}

#[tokio::test]
async fn a_card_whose_files_cannot_be_read_is_reported_unchecked() {
    let pushed = BTreeMap::from([("e:/cave::a.rs".to_owned(), "a.rs".to_owned())]);
    let others = [pickup(B, "THE-2", 1, 1), pickup(B, "THE-3", 1, 2)];
    let r = report(&others, &pushed, |p| async move {
        if p.card == "THE-2" {
            Ok(vec![touched("e:/cave::a.rs")])
        } else {
            Err("agent-graph refused (forbidden: no roots)".to_owned())
        }
    })
    .await;
    assert_eq!(r.overlaps.len(), 1);
    assert_eq!(r.overlaps[0].card, "THE-2");
    assert_eq!(r.unchecked.len(), 1);
    assert!(r.unchecked[0].contains("card THE-3"), "{:?}", r.unchecked);

    // Nothing pushed, nothing asked.
    let r = report(&others, &BTreeMap::new(), |_| async {
        panic!("agent-graph was asked with nothing pushed")
    })
    .await;
    assert_eq!(r, Default::default());
}

#[tokio::test]
async fn a_missing_agent_graph_is_a_check_that_could_not_run() {
    let cfg = AgentGraphConfig {
        bin: temp_dir("no-agent-graph")
            .join("agent-graph-missing")
            .to_string_lossy()
            .into_owned(),
        timeout: Duration::from_millis(500),
    };
    let e = card_touches(&cfg, B, "THE-2").await.unwrap_err();
    assert!(e.contains("cannot run"), "{e}");
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.autocrlf=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn commit(dir: &Path, files: &[&str]) -> String {
    for f in files {
        let path = dir.join(f);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, f).unwrap();
    }
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", "c"]);
    git(dir, &["rev-parse", "HEAD"])
}

#[test]
fn pushed_files_are_keyed_by_the_main_checkout_from_a_worktree() {
    let dir = temp_dir("overlap-git");
    let main = dir.join("main");
    std::fs::create_dir_all(&main).unwrap();
    git(&main, &["init", "-q", "-b", "main"]);
    let base = commit(&main, &["old.rs"]);
    let wt = dir.join("wt");
    git(
        &main,
        &["worktree", "add", "-q", "-b", "feat", wt.to_str().unwrap()],
    );
    commit(&wt, &["src/New Name.rs"]);
    let head = commit(&wt, &["b.rs"]);
    let root = git(&main, &["rev-parse", "--show-toplevel"]);

    // An update the remote has: only what changed since its commit.
    let update = Update {
        local_ref: "refs/heads/feat".into(),
        local_sha: head.clone(),
        remote_ref: "refs/heads/feat".into(),
        remote_sha: base,
    };
    let files = pushed_files(&wt, std::slice::from_ref(&update)).unwrap();
    let want = BTreeMap::from([
        (repo_key(&root, "b.rs"), "b.rs".to_owned()),
        (
            repo_key(&root, "src/New Name.rs"),
            "src/New Name.rs".to_owned(),
        ),
    ]);
    assert_eq!(files, want);

    // A new branch: every commit no remote has, which here is all of them.
    let new = Update {
        remote_sha: ZERO.into(),
        ..update.clone()
    };
    let files = pushed_files(&wt, &[new]).unwrap();
    assert!(files.contains_key(&repo_key(&root, "old.rs")), "{files:?}");
    assert_eq!(files.len(), 3);

    // A remote commit git does not have falls back to the same.
    let unknown = Update {
        remote_sha: "2222222222222222222222222222222222222222".into(),
        ..update.clone()
    };
    assert_eq!(pushed_files(&wt, &[unknown]).unwrap().len(), 3);

    // A delete pushes no files.
    let delete = Update {
        local_ref: "(delete)".into(),
        local_sha: ZERO.into(),
        ..update
    };
    assert!(pushed_files(&wt, &[delete]).unwrap().is_empty());
}
