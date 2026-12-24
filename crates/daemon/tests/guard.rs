//! The git pre-push fencing guard (THE-1928).

mod common;

use std::cell::Cell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use caravanserai_daemon::api::{ApiError, Refusal};
use caravanserai_daemon::guard::{
    Binding, Bindings, MIN_RETRY, Update, confirm, heartbeat_envelope, held_pickup, held_until,
    lapsed, parse_updates, plan, pusher, refusal,
};
use caravanserai_daemon::store::{Pickup, Store};
use common::{B, FakeBoard, HeartbeatCall, board_key, h, other_prev, sign_receipt, test_key};
use serde_json::{Value, json};

const SHA: &str = "1111111111111111111111111111111111111111";
const ZERO: &str = "0000000000000000000000000000000000000000";
const WAIT: Duration = Duration::from_millis(200);

/// A fresh wait allowance of [`WAIT`].
fn wait() -> Cell<Duration> {
    Cell::new(WAIT)
}

fn update(local: &str, local_sha: &str, remote: &str) -> Update {
    Update {
        local_ref: local.into(),
        local_sha: local_sha.into(),
        remote_ref: remote.into(),
        remote_sha: SHA.into(),
    }
}

struct Fixed(HashMap<String, Result<Option<Binding>, String>>);

impl Bindings for Fixed {
    fn binding(&self, branch: &str) -> Result<Option<Binding>, String> {
        self.0.get(branch).cloned().unwrap_or(Ok(None))
    }

    fn head(&self) -> Result<Option<String>, String> {
        Ok(None)
    }
}

/// Bindings in a repository whose current branch is `head`.
struct OnBranch<'a>(Fixed, Result<Option<&'a str>, &'a str>);

impl Bindings for OnBranch<'_> {
    fn binding(&self, branch: &str) -> Result<Option<Binding>, String> {
        self.0.binding(branch)
    }

    fn head(&self) -> Result<Option<String>, String> {
        self.1.map(|b| b.map(str::to_owned)).map_err(str::to_owned)
    }
}

fn bound(card: &str) -> Result<Option<Binding>, String> {
    Ok(Some(Binding {
        board: B.into(),
        card: card.into(),
    }))
}

fn pickup(card: &str, lease_epoch: i64, seq: i64) -> Pickup {
    Pickup {
        board: B.into(),
        card: card.into(),
        agent: "codex@cave".into(),
        session: "sess-a".into(),
        lease_epoch,
        seq,
        claimed_at: 100 + seq,
        released_at: None,
    }
}

/// A receipt for the heartbeat in `call`, as the home would sign it, for
/// `p`'s card at `epoch`, signed by the board key of `seed`.
fn heartbeat_receipt(p: &Pickup, call: &HeartbeatCall, epoch: i64, seed: u8) -> Value {
    let (k, key) = board_key(seed);
    let envelope = heartbeat_envelope(p, &call.0, call.3);
    sign_receipt(
        &k,
        &json!({
            "v": 1, "board": B, "seq": 41, "sender": p.agent, "message_id": call.0,
            "envelope": h(&envelope), "prev": other_prev(),
            "card": { "id": p.card, "generation": 3, "lease_epoch": epoch },
            "committed_at": 1_797_035_468_174_i64, "key": key
        }),
    )
}

fn board_replying(
    f: impl Fn(&HeartbeatCall) -> Result<Value, ApiError> + Send + Sync + 'static,
) -> Arc<FakeBoard> {
    let b = Arc::new(FakeBoard::default());
    *b.heartbeat_reply.lock().unwrap() = Some(Arc::new(f));
    b
}

fn refused(code: &str) -> ApiError {
    ApiError::Refused(Refusal {
        code: code.into(),
        message: "no".into(),
        details: None,
    })
}

#[test]
fn hook_lines_are_read_and_branches_found() {
    let stdin = format!(
        "refs/heads/feat {SHA} refs/heads/feat {ZERO}\n\
         (delete) {ZERO} refs/heads/old {SHA}\n\
         refs/tags/v1 {SHA} refs/tags/v1 {ZERO}\n\n"
    );
    let updates = parse_updates(&stdin).unwrap();
    assert_eq!(updates.len(), 3);
    assert_eq!(updates[0].branches(), ["feat"]);
    assert!(updates[1].is_delete());
    assert_eq!(updates[1].branches(), ["old"]);
    assert_eq!(updates[2].target(), None);
    assert!(updates[2].branches().is_empty());
    assert!(parse_updates("refs/heads/feat only-two").is_err());
    assert_eq!(parse_updates("").unwrap(), vec![]);
}

#[test]
fn the_plan_checks_each_bound_card_once() {
    let bindings = Fixed(HashMap::from([
        ("a".to_owned(), bound("THE-2")),
        ("b".to_owned(), bound("THE-1")),
        ("c".to_owned(), bound("THE-2")),
    ]));
    let updates = [
        update("refs/heads/a", SHA, "refs/heads/a"),
        update("refs/heads/b", SHA, "refs/heads/b"),
        update("refs/heads/c", SHA, "refs/heads/c"),
        update("refs/heads/free", SHA, "refs/heads/free"),
        update("refs/tags/v1", SHA, "refs/tags/v1"),
    ];
    let cards: Vec<String> = plan(&updates, &bindings, false)
        .unwrap()
        .into_iter()
        .map(|b| b.card)
        .collect();
    assert_eq!(cards, ["THE-1", "THE-2"]);
}

#[test]
fn an_unbound_branch_is_refused_only_when_cards_are_required() {
    let bindings = Fixed(HashMap::new());
    let updates = [
        update("refs/heads/free", SHA, "refs/heads/free"),
        update("refs/tags/v1", SHA, "refs/tags/v1"),
    ];
    assert_eq!(plan(&updates, &bindings, false).unwrap(), vec![]);
    let e = plan(&updates, &bindings, true).unwrap_err();
    assert!(e.contains("branch free is not tied to a card"), "{e}");
    // Tags are not branches, so even required they pass.
    let tags = [update("refs/tags/v1", SHA, "refs/tags/v1")];
    assert_eq!(plan(&tags, &bindings, true).unwrap(), vec![]);
}

#[test]
fn a_binding_that_cannot_be_read_refuses_the_push() {
    let bindings = Fixed(HashMap::from([(
        "a".to_owned(),
        Err("no board for card THE-1".to_owned()),
    )]));
    let updates = [update("refs/heads/a", SHA, "refs/heads/a")];
    assert!(plan(&updates, &bindings, false).is_err());
}

#[test]
fn a_delete_is_checked_against_the_deleted_branch() {
    let bindings = Fixed(HashMap::from([("old".to_owned(), bound("THE-1"))]));
    let updates = [update("(delete)", ZERO, "refs/heads/old")];
    assert_eq!(plan(&updates, &bindings, false).unwrap().len(), 1);
}

#[test]
fn the_newest_unreleased_pickup_is_the_one_checked() {
    let s = Store::open_in_memory().unwrap();
    let b = Binding {
        board: B.into(),
        card: "THE-1".into(),
    };
    let e = held_pickup(&s, &b, None).unwrap_err();
    assert!(e.contains("never claimed"), "{e}");

    s.record_pickup(&pickup("THE-1", 1, 10)).unwrap();
    s.record_pickup(&pickup("THE-1", 2, 20)).unwrap();
    assert_eq!(held_pickup(&s, &b, None).unwrap().lease_epoch, 2);

    s.release(B, "THE-1", 2, 500).unwrap();
    let e = held_pickup(&s, &b, None).unwrap_err();
    assert!(e.contains("released"), "{e}");
}

/// A pickup of THE-1 by `agent`.
fn pickup_by(agent: &str, lease_epoch: i64, seq: i64) -> Pickup {
    Pickup {
        agent: agent.into(),
        ..pickup("THE-1", lease_epoch, seq)
    }
}

#[test]
fn the_newest_pickup_must_be_by_the_agent_pushing() {
    let s = Store::open_in_memory().unwrap();
    let b = Binding {
        board: B.into(),
        card: "THE-1".into(),
    };
    s.record_pickup(&pickup_by("codex@cave", 1, 10)).unwrap();
    assert_eq!(
        held_pickup(&s, &b, Some("codex@cave")).unwrap().lease_epoch,
        1
    );
    // Another agent claimed the card since: only that agent's push passes.
    s.record_pickup(&pickup_by("claude@cave", 2, 20)).unwrap();
    let e = held_pickup(&s, &b, Some("codex@cave")).unwrap_err();
    assert!(
        e.contains("claude@cave") && e.contains("not codex@cave"),
        "{e}"
    );
    let p = held_pickup(&s, &b, Some("claude@cave")).unwrap();
    assert_eq!((p.agent.as_str(), p.lease_epoch), ("claude@cave", 2));
    // An agent that never held the card is refused too.
    assert!(held_pickup(&s, &b, Some("grok@cave")).is_err());
}

#[test]
fn a_card_several_agents_held_needs_the_agent_named() {
    let s = Store::open_in_memory().unwrap();
    let b = Binding {
        board: B.into(),
        card: "THE-1".into(),
    };
    // One agent, however often it claimed: no name is needed.
    s.record_pickup(&pickup_by("codex@cave", 1, 10)).unwrap();
    s.record_pickup(&pickup_by("codex@cave", 2, 20)).unwrap();
    assert_eq!(held_pickup(&s, &b, None).unwrap().lease_epoch, 2);

    s.record_pickup(&pickup_by("claude@cave", 3, 30)).unwrap();
    let e = held_pickup(&s, &b, None).unwrap_err();
    for part in [
        "claude@cave",
        "codex@cave",
        "--agent",
        "CARAVANSERAI_AGENT",
        "caravanserai.agent",
    ] {
        assert!(e.contains(part), "{e}");
    }
    // The earlier holder may still be running after its pickup was released.
    s.release(B, "THE-1", 1, 500).unwrap();
    s.release(B, "THE-1", 2, 500).unwrap();
    assert!(held_pickup(&s, &b, None).is_err());
    assert_eq!(
        held_pickup(&s, &b, Some("claude@cave"))
            .unwrap()
            .lease_epoch,
        3
    );
}

#[test]
fn the_option_names_the_agent_before_the_environment_and_git_config() {
    let config = || Ok(Some("config@cave".to_owned()));
    let some = |s: &str| Some(s.to_owned());
    assert_eq!(
        pusher(some("opt@cave"), some("env@cave"), config).unwrap(),
        some("opt@cave")
    );
    assert_eq!(
        pusher(None, some("env@cave"), config).unwrap(),
        some("env@cave")
    );
    // An empty name names nobody.
    assert_eq!(
        pusher(some(""), some(" "), config).unwrap(),
        some("config@cave")
    );
    assert_eq!(pusher(None, None, || Ok(None)).unwrap(), None);
    // A git config that cannot be read refuses the push.
    assert!(pusher(None, None, || Err("bad config".into())).is_err());
}

/// A repository on branch `work`, tied to THE-1, and a daemon config with
/// the agents `codex@cave` and `claude@cave` beside it.
fn repo(name: &str) -> PathBuf {
    let dir = common::temp_dir(name);
    let config = format!(
        "state = \"state/daemon.sqlite\"\n[[boards]]\n\
         ticket = \"caravanserai:1/{B}?key={}&home=https://a.example/boards/{B}\"\n\
         [[boards.agents]]\nid = \"codex@cave\"\ntoken_file = \"none\"\n\
         [[boards.agents]]\nid = \"claude@cave\"\ntoken_file = \"none\"\n",
        test_key()
    );
    std::fs::write(dir.join("daemon.toml"), config).unwrap();
    git(&dir, &["init", "-q"]);
    git(&dir, &["symbolic-ref", "HEAD", "refs/heads/work"]);
    git(&dir, &["config", "caravanserai.board", B]);
    git(&dir, &["config", "branch.work.caravanserai-card", "THE-1"]);
    dir
}

fn git(dir: &Path, args: &[&str]) {
    let ok = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env_remove("GIT_DIR")
        .status()
        .unwrap()
        .success();
    assert!(ok, "git {args:?}");
}

/// Run the hook in `dir` with `line` on stdin: whether the push may go on,
/// and stderr.
fn pre_push(dir: &Path, args: &[&str], agent_env: Option<&str>, line: &str) -> (bool, String) {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_caravanserai-daemon"));
    cmd.current_dir(dir)
        .args(["pre-push", "--config", "daemon.toml"])
        .args(args)
        .args(["origin", "https://git.example/repo"])
        .env_remove("GIT_DIR")
        .env_remove("CARAVANSERAI_AGENT")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if let Some(a) = agent_env {
        cmd.env("CARAVANSERAI_AGENT", a);
    }
    let mut child = cmd.spawn().unwrap();
    std::io::Write::write_all(&mut child.stdin.take().unwrap(), line.as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

#[test]
fn the_hook_takes_the_agent_from_the_option_the_environment_or_git_config() {
    let dir = repo("pusher");
    let store = Store::open(&dir.join("state/daemon.sqlite")).unwrap();
    store
        .record_pickup(&pickup_by("codex@cave", 1, 10))
        .unwrap();
    store
        .record_pickup(&pickup_by("claude@cave", 2, 20))
        .unwrap();
    let line = format!("refs/heads/work {SHA} refs/heads/work {ZERO}\n");
    // The agent's lease is the one checked, which fails here for want of a
    // token; any other refusal comes before that check.
    let checked = "cannot read token file";

    let (ok, e) = pre_push(&dir, &[], None, &line);
    assert!(!ok && e.contains("--agent") && !e.contains(checked), "{e}");

    let (ok, e) = pre_push(&dir, &[], Some("codex@cave"), &line);
    assert!(!ok && e.contains("not codex@cave"), "{e}");
    let (ok, e) = pre_push(&dir, &[], Some("claude@cave"), &line);
    assert!(!ok && e.contains(checked), "{e}");

    git(&dir, &["config", "caravanserai.agent", "codex@cave"]);
    let (ok, e) = pre_push(&dir, &[], None, &line);
    assert!(!ok && e.contains("not codex@cave"), "{e}");
    let (ok, e) = pre_push(&dir, &[], Some("claude@cave"), &line);
    assert!(!ok && e.contains(checked), "{e}");
    let args = ["--agent", "codex@cave"];
    let (ok, e) = pre_push(&dir, &args, Some("claude@cave"), &line);
    assert!(!ok && e.contains("not codex@cave"), "{e}");
    drop(store);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_hook_checks_the_current_branch_when_head_is_pushed_elsewhere() {
    let dir = repo("head");
    // The bound branch has no pickup, so a check of it refuses the push.
    let line = format!("HEAD {SHA} refs/heads/other {ZERO}\n");
    let (ok, e) = pre_push(&dir, &[], None, &line);
    assert!(!ok && e.contains("never claimed"), "{e}");
    // Deleting an unbound branch pushes nothing of the current one.
    let line = format!("(delete) {ZERO} refs/heads/other {SHA}\n");
    let (ok, e) = pre_push(&dir, &[], None, &line);
    assert!(ok, "{e}");
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn a_held_lease_passes_with_a_receipt_for_the_heartbeat() {
    let p = pickup("THE-1", 3, 10);
    let pc = p.clone();
    let board = board_replying(move |call| Ok(heartbeat_receipt(&pc, call, 3, 7)));
    let receipt = confirm(board.as_ref(), &test_key(), &p, Some(60_000), &wait())
        .await
        .unwrap();
    assert_eq!(receipt.card.unwrap().lease_epoch, 3);
    let calls = board.heartbeats.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    let (id, card, epoch, lease_ms) = &calls[0];
    assert!(id.starts_with("pre-push."), "{id}");
    assert_eq!(
        (card.as_str(), *epoch, *lease_ms),
        ("THE-1", 3, Some(60_000))
    );
}

#[tokio::test]
async fn a_lost_lease_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    let b = Binding {
        board: B.into(),
        card: "THE-1".into(),
    };
    for code in ["stale_lease", "not_holder"] {
        let board = board_replying(move |_| Err(refused(code)));
        let e = confirm(board.as_ref(), &test_key(), &p, None, &wait())
            .await
            .unwrap_err();
        assert!(matches!(&e, ApiError::Refused(r) if r.code == code));
        let text = refusal(&b, &e);
        assert!(text.contains("no longer held"), "{text}");
    }
}

#[tokio::test]
async fn an_unreachable_home_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    let b = Binding {
        board: B.into(),
        card: "THE-1".into(),
    };
    let board = board_replying(|_| Err(ApiError::Transport("connection refused".into())));
    let e = confirm(board.as_ref(), &test_key(), &p, None, &wait())
        .await
        .unwrap_err();
    let text = refusal(&b, &e);
    assert!(text.contains("cannot reach the home"), "{text}");
}

#[tokio::test]
async fn a_receipt_signed_by_another_key_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    let pc = p.clone();
    let board = board_replying(move |call| Ok(heartbeat_receipt(&pc, call, 3, 8)));
    let e = confirm(board.as_ref(), &test_key(), &p, None, &wait())
        .await
        .unwrap_err();
    assert!(
        matches!(&e, ApiError::Protocol(m) if m.contains("does not verify")),
        "{e}"
    );
}

#[tokio::test]
async fn a_receipt_for_another_heartbeat_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    // A good signature over a receipt for some earlier heartbeat.
    let pc = p.clone();
    let board = board_replying(move |call| {
        let mut other = call.clone();
        other.0 = "pre-push.EARLIER".into();
        Ok(heartbeat_receipt(&pc, &other, 3, 7))
    });
    let e = confirm(board.as_ref(), &test_key(), &p, None, &wait())
        .await
        .unwrap_err();
    assert!(
        matches!(&e, ApiError::Protocol(m) if m.contains("not for the heartbeat")),
        "{e}"
    );
}

#[tokio::test]
async fn a_receipt_at_another_epoch_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    let pc = p.clone();
    let board = board_replying(move |call| Ok(heartbeat_receipt(&pc, call, 4, 7)));
    let e = confirm(board.as_ref(), &test_key(), &p, None, &wait())
        .await
        .unwrap_err();
    assert!(
        matches!(&e, ApiError::Protocol(m) if m.contains("lease epoch 3")),
        "{e}"
    );
}

fn rate_limited(after_ms: u64) -> ApiError {
    ApiError::Refused(Refusal {
        code: "rate_limited".into(),
        message: "too soon".into(),
        details: Some(json!({ "retry_after_ms": after_ms, "limit": "heartbeat" })),
    })
}

#[tokio::test]
async fn a_rate_limited_check_waits_and_asks_again() {
    let p = pickup("THE-1", 3, 10);
    let pc = p.clone();
    let tries = AtomicUsize::new(0);
    let board = board_replying(move |call| {
        if tries.fetch_add(1, Ordering::SeqCst) == 0 {
            Err(rate_limited(50))
        } else {
            Ok(heartbeat_receipt(&pc, call, 3, 7))
        }
    });
    confirm(board.as_ref(), &test_key(), &p, None, &wait())
        .await
        .unwrap();
    let calls = board.heartbeats.lock().unwrap().clone();
    assert_eq!(calls.len(), 2);
    // Each try is its own envelope.
    assert_ne!(calls[0].0, calls[1].0);
}

#[tokio::test]
async fn a_rate_limit_longer_than_the_wait_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    let board = board_replying(|_| Err(rate_limited(30_000)));
    let e = confirm(board.as_ref(), &test_key(), &p, None, &wait())
        .await
        .unwrap_err();
    assert!(matches!(&e, ApiError::Refused(r) if r.code == "rate_limited"));
    assert_eq!(board.heartbeats.lock().unwrap().len(), 1);
    let b = Binding {
        board: B.into(),
        card: "THE-1".into(),
    };
    assert!(refusal(&b, &e).contains("push again shortly"));
}

#[test]
fn a_push_is_checked_against_the_branch_it_writes_whatever_the_source() {
    let bindings = Fixed(HashMap::from([("feat".to_owned(), bound("THE-1"))]));
    // `git push origin HEAD:feat`, a tag pushed into a branch, and an
    // unbound local branch pushed into a bound one.
    for source in ["HEAD", "refs/tags/v1", "refs/heads/scratch", "main~2"] {
        let updates = [update(source, SHA, "refs/heads/feat")];
        let cards = plan(&updates, &bindings, false).unwrap();
        assert_eq!(cards.len(), 1, "{source}");
        assert_eq!(cards[0].card, "THE-1");
    }
}

#[test]
fn a_bound_local_branch_pushed_elsewhere_is_checked_too() {
    let bindings = Fixed(HashMap::from([("scratch".to_owned(), bound("THE-1"))]));
    let updates = [update("refs/heads/scratch", SHA, "refs/heads/feature-x")];
    assert_eq!(plan(&updates, &bindings, true).unwrap().len(), 1);
}

#[test]
fn a_head_source_is_checked_as_the_current_branch() {
    let on = |head| {
        OnBranch(
            Fixed(HashMap::from([("work".to_owned(), bound("THE-1"))])),
            head,
        )
    };
    for remote in ["refs/heads/other", "refs/for/main"] {
        let head = [update("HEAD", SHA, remote)];
        assert_eq!(plan(&head, &on(Ok(Some("work"))), true).unwrap().len(), 1);
        // A detached HEAD is no branch.
        assert!(
            plan(&head, &on(Ok(None)), false).unwrap().is_empty(),
            "{remote}"
        );
        // A HEAD that cannot be read refuses the push.
        assert!(plan(&head, &on(Err("no")), false).is_err(), "{remote}");
    }
    // Neither a delete nor a named source asks for it.
    let other = [
        update("HEAD", ZERO, "refs/heads/old"),
        update("refs/heads/free", SHA, "refs/heads/free"),
    ];
    assert!(plan(&other, &on(Err("no")), false).unwrap().is_empty());
}

#[test]
fn required_cards_apply_to_symbolic_sources() {
    let bindings = Fixed(HashMap::new());
    let updates = [update("HEAD", SHA, "refs/heads/feat")];
    let e = plan(&updates, &bindings, true).unwrap_err();
    assert!(e.contains("branch feat is not tied to a card"), "{e}");
}

#[tokio::test]
async fn a_zero_retry_after_still_uses_up_the_wait() {
    let p = pickup("THE-1", 3, 10);
    let board = board_replying(|_| Err(rate_limited(0)));
    let e = confirm(board.as_ref(), &test_key(), &p, None, &wait())
        .await
        .unwrap_err();
    assert!(matches!(&e, ApiError::Refused(r) if r.code == "rate_limited"));
    // One try, then one more per MIN_RETRY that fits in WAIT.
    let most = 1 + (WAIT.as_millis() / MIN_RETRY.as_millis()) as usize;
    assert_eq!(board.heartbeats.lock().unwrap().len(), most);
}

#[tokio::test]
async fn a_check_retried_after_a_move_keeps_one_wait_allowance() {
    let p = pickup("THE-1", 3, 10);
    let left = wait();
    // The old home rate-limits once, then says the board moved.
    let tries = AtomicUsize::new(0);
    let old = board_replying(move |_| {
        if tries.fetch_add(1, Ordering::SeqCst) == 0 {
            Err(rate_limited(150))
        } else {
            Err(refused("moved"))
        }
    });
    let e = confirm(old.as_ref(), &test_key(), &p, None, &left)
        .await
        .unwrap_err();
    assert!(e.is_moved());
    // The new home asks for as much again, which is more than is left.
    let new = board_replying(|_| Err(rate_limited(150)));
    let e = confirm(new.as_ref(), &test_key(), &p, None, &left)
        .await
        .unwrap_err();
    assert!(matches!(&e, ApiError::Refused(r) if r.code == "rate_limited"));
    assert_eq!(new.heartbeats.lock().unwrap().len(), 1);
}

#[test]
fn a_lease_confirmed_earlier_lapses_after_its_length() {
    let start = Instant::now();
    let b = |card: &str| Binding {
        board: B.into(),
        card: card.into(),
    };
    let confirmed = [
        (b("THE-1"), held_until(start, Some(20_000))),
        (b("THE-2"), held_until(start, None)),
    ];
    assert!(lapsed(&confirmed, start + Duration::from_secs(19)).is_empty());
    let gone = lapsed(&confirmed, start + Duration::from_secs(31));
    assert_eq!(gone, [&confirmed[0].0]);
    assert_eq!(
        lapsed(&confirmed, start + Duration::from_secs(300)).len(),
        2
    );
}

/// A home that answers every heartbeat with a receipt at `seq` 41, whatever
/// the heartbeat was: a board key that signs two histories. Its origin.
async fn home_stuck_at_one_seq(p: Pickup) -> String {
    use http_body_util::{BodyExt, Full};
    use hyper::{Request, Response, body::Incoming};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let answer = move |m: Value| -> Option<Value> {
        let args = &m["params"]["arguments"];
        let result = match m["method"].as_str()? {
            "initialize" => json!({
                "protocolVersion": m["params"]["protocolVersion"], "capabilities": {"tools": {}},
                "serverInfo": {"name": "t", "version": "1"}
            }),
            "tools/call" => {
                let call: HeartbeatCall = (
                    args["message_id"].as_str()?.into(),
                    args["card_id"].as_str()?.into(),
                    args["lease_epoch"].as_i64()?,
                    args["lease_ms"].as_u64(),
                );
                let receipt = heartbeat_receipt(&p, &call, p.lease_epoch, 7);
                json!({"content": [], "structuredContent": receipt})
            }
            _ => return None,
        };
        Some(json!({"jsonrpc": "2.0", "id": m["id"], "result": result}))
    };
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let answer = answer.clone();
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let answer = answer.clone();
                async move {
                    let body = req.into_body().collect().await.unwrap().to_bytes();
                    let reply = serde_json::from_slice(&body).ok().and_then(answer);
                    let status = if reply.is_some() { 200 } else { 202 };
                    let text = reply.map(|r| r.to_string()).unwrap_or_default();
                    Response::builder()
                        .status(status)
                        .header("content-type", "application/json")
                        .body(Full::new(bytes::Bytes::from(text)))
                }
            });
            tokio::spawn(
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(hyper_util::rt::TokioIo::new(stream), service),
            );
        }
    });
    origin
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_push_whose_receipt_contradicts_one_seen_before_is_refused() {
    let dir = repo("fork");
    let held = pickup("THE-1", 3, 10);
    let origin = home_stuck_at_one_seq(held.clone()).await;
    let config = std::fs::read_to_string(dir.join("daemon.toml")).unwrap();
    let config = config
        .replace(
            "[[boards.agents]]\nid = \"codex",
            &format!("dial = \"{origin}\"\n[[boards.agents]]\nid = \"codex"),
        )
        .replace("\"none\"", "\"token\"");
    std::fs::write(dir.join("daemon.toml"), config).unwrap();
    std::fs::write(dir.join("token"), "t").unwrap();
    let store = Store::open(&dir.join("state/daemon.sqlite")).unwrap();
    store.record_pickup(&held).unwrap();
    let line = format!("refs/heads/work {SHA} refs/heads/work {ZERO}\n");

    let (ok, e) = pre_push(&dir, &[], None, &line);
    assert!(ok && e.contains("is held at lease epoch 3"), "{e}");
    // The first push's heartbeat took seq 41. Another receipt there, for the
    // second push's, is a fork.
    let (ok, e) = pre_push(&dir, &[], None, &line);
    assert!(!ok && e.contains("receipt check fork failed"), "{e}");
    assert!(!e.contains("is held at lease epoch"), "{e}");
    drop(store);
    let _ = std::fs::remove_dir_all(dir);
}
