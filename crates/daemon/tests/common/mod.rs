//! Fakes shared by the daemon tests.

#![allow(dead_code)]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use caravanserai_core::{HOME_DOMAIN, RECEIPT_DOMAIN, b64url, hash, jcs};
use caravanserai_daemon::BoxFut;
use caravanserai_daemon::api::{
    AckOutput, ApiError, BoardApi, InboxItem, InboxPage, ReadyCard, Receipt,
};
use caravanserai_daemon::config::AgentConfig;
use caravanserai_daemon::daemon::ApiFactory;
use caravanserai_daemon::home::HomeFetcher;
use caravanserai_daemon::sync::{DispatchError, Dispatcher, Recipient};
use ed25519_dalek::{Signer as _, SigningKey};
use serde_json::{Value, json};
use tokio::sync::Notify;

pub const B: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
pub const EPOCH: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
pub const EPOCH2: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4G";

/// A fresh directory under the system temp dir, by its absolute path, so that
/// a program started in another directory finds it too.
pub fn temp_dir(name: &str) -> PathBuf {
    let temp = std::path::absolute(std::env::temp_dir()).unwrap();
    let dir = temp.join(format!(
        "caravanserai-daemon-{name}-{}-{}",
        std::process::id(),
        ulid::Ulid::new()
    ));
    // Private, as the daemon requires of its state directory.
    caravanserai_daemon::store::private_dir(&dir).unwrap();
    dir
}

/// Make the token file `path` as its owner should: on Unix with mode 0600
/// before the token is in it.
pub fn write_token(path: &Path, token: &str) {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path).unwrap();
    // A file that was there kept its mode.
    #[cfg(unix)]
    set_mode(path, 0o600);
    std::io::Write::write_all(&mut file, token.as_bytes()).unwrap();
}

/// Give the file `path` the mode `mode`.
#[cfg(unix)]
pub fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

/// Run this binary's test `name` again in a process of its own, as `setup`
/// prepares it (its environment, its working directory), and check that it
/// passes. True in that process, where the test goes on; false in the first
/// one, where it is done.
pub fn in_child(name: &str, setup: impl FnOnce(&mut std::process::Command)) -> bool {
    const CHILD: &str = "CVS_TEST_CHILD";
    if std::env::var_os(CHILD).is_some() {
        return true;
    }
    let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", name, "--nocapture"]).env(CHILD, "1");
    setup(&mut cmd);
    let out = cmd.output().unwrap();
    assert!(
        out.status.success(),
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    false
}

/// What the process logs from now on.
#[derive(Clone, Default)]
pub struct Log(Arc<Mutex<Vec<u8>>>);

impl Log {
    /// Keep everything logged at `debug` and above, in place of a subscriber
    /// of this process's own. Only for a test in a process of its own
    /// ([`in_child`]): a log statement that another test registered before
    /// stays off.
    pub fn keep() -> Log {
        let log = Log::default();
        let writer = log.clone();
        tracing::subscriber::set_global_default(
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::DEBUG)
                .with_ansi(false)
                .with_writer(move || writer.clone())
                .finish(),
        )
        .unwrap();
        log
    }

    pub fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }
}

impl std::io::Write for Log {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// An envelope for an inbox item. A card kind goes to `@board`.
pub fn envelope(kind: &str, card: Option<&str>, message_id: &str) -> Value {
    envelope_to("codex@cave", kind, card, message_id)
}

/// The same, with an agent kind addressed to `agent`.
pub fn envelope_to(agent: &str, kind: &str, card: Option<&str>, message_id: &str) -> Value {
    let recipient = if kind.starts_with("card.") {
        "@board"
    } else {
        agent
    };
    let mut e = json!({
        "v": 1, "board": B, "message_id": message_id, "sender": "lead@cave",
        "recipient": recipient, "kind": kind, "payload": {}
    });
    if let Some(c) = card {
        e["card"] = json!({ "id": c });
    }
    e
}

/// An inbox item with a receipt signed by the test board key. Its `seq` is
/// `2 * dseq + 100`: rising with `dseq`, and never next to another item's,
/// so the `prev` check never applies to these.
pub fn item(dseq: i64, kind: &str, card: Option<&str>) -> InboxItem {
    let envelope = envelope(kind, card, &format!("m-{dseq}"));
    let receipt = receipt(2 * dseq + 100, &envelope, &other_prev());
    InboxItem {
        dseq,
        envelope,
        receipt,
    }
}

/// H of a JSON value, as the core computes it.
pub fn h(v: &Value) -> String {
    hash(&jcs::parse_plain(v.to_string().as_bytes()).unwrap())
}

/// A `prev` that is no receipt's hash.
pub fn other_prev() -> String {
    format!("sha256:{}", "1".repeat(64))
}

/// The body of a receipt for `envelope` at `seq` (spec section 8.1). It
/// names the card for a card kind only.
pub fn receipt_body(seq: i64, envelope: &Value, prev: &str) -> Value {
    let (_, key) = board_key(7);
    let mut body = json!({
        "v": 1, "board": B, "seq": seq, "sender": envelope["sender"],
        "message_id": envelope["message_id"], "envelope": h(envelope), "prev": prev,
        "committed_at": 1_797_035_468_174_i64, "key": key
    });
    if envelope["kind"]
        .as_str()
        .is_some_and(|k| k.starts_with("card."))
    {
        body["card"] = json!({ "id": envelope["card"]["id"], "generation": 9, "lease_epoch": 3 });
    }
    body
}

/// `body` signed with `k` (section 8.3).
pub fn sign_receipt(k: &SigningKey, body: &Value) -> Value {
    let mut msg = RECEIPT_DOMAIN.to_vec();
    msg.extend_from_slice(canonical(&body.to_string()).as_bytes());
    let mut signed = body.clone();
    signed["sig"] = json!(b64url(&k.sign(&msg).to_bytes()));
    signed
}

/// A receipt for `envelope` at `seq`, signed by the test board key.
pub fn receipt(seq: i64, envelope: &Value, prev: &str) -> Value {
    sign_receipt(&board_key(7).0, &receipt_body(seq, envelope, prev))
}

/// One recorded claim: message ID, card, generation, lease_ms.
pub type ClaimCall = (String, String, i64, Option<u64>);

/// One recorded heartbeat: message ID, card, lease epoch, lease_ms.
pub type HeartbeatCall = (String, String, i64, Option<u64>);

/// How a fake board answers a claim, given the call.
pub type ClaimReply = Arc<dyn Fn(&ClaimCall) -> Result<Value, ApiError> + Send + Sync>;

/// The body of the receipt for `agent`'s claim `call`, committed at `seq`
/// under lease epoch 2.
pub fn claim_body(agent: &str, seq: i64, call: &ClaimCall) -> Value {
    let (message_id, card, generation, lease_ms) = call;
    let payload = match lease_ms {
        Some(l) => json!({ "lease_ms": l }),
        None => json!({}),
    };
    let envelope = json!({
        "v": 1, "board": B, "message_id": message_id, "sender": agent,
        "recipient": "@board", "kind": "card.claim",
        "card": { "id": card, "generation": generation }, "payload": payload
    });
    let mut body = receipt_body(seq, &envelope, &other_prev());
    body["committed_at"] = json!(1234);
    body["card"] = json!({ "id": card, "generation": generation + 1, "lease_epoch": 2 });
    body
}

/// How a fake board answers a heartbeat, given the call.
pub type HeartbeatReply = Arc<dyn Fn(&HeartbeatCall) -> Result<Value, ApiError> + Send + Sync>;

/// A board that serves a fixed inbox and records every call.
#[derive(Default)]
pub struct FakeBoard {
    pub page: Mutex<Option<InboxPage>>,
    pub inbox_calls: AtomicUsize,
    pub acks: AtomicUsize,
    pub claims: Mutex<Vec<ClaimCall>>,
    pub claim_reply: Mutex<Option<ClaimReply>>,
    pub heartbeats: Mutex<Vec<HeartbeatCall>>,
    pub heartbeat_reply: Mutex<Option<HeartbeatReply>>,
    pub inbox_error: Mutex<Option<ApiError>>,
    /// The limit the last inbox call asked for.
    pub last_limit: Mutex<Option<u32>>,
    pub called: Notify,
}

impl FakeBoard {
    pub fn with_page(epoch: &str, items: Vec<InboxItem>) -> Arc<FakeBoard> {
        let b = FakeBoard::default();
        b.set_page(epoch, items);
        Arc::new(b)
    }

    pub fn set_page(&self, epoch: &str, items: Vec<InboxItem>) {
        *self.page.lock().unwrap() = Some(InboxPage {
            epoch: epoch.into(),
            cursor: 0,
            items,
        });
    }

    /// Answer every claim from now on with `reply`.
    pub fn answer_claims(
        &self,
        reply: impl Fn(&ClaimCall) -> Result<Value, ApiError> + Send + Sync + 'static,
    ) {
        *self.claim_reply.lock().unwrap() = Some(Arc::new(reply));
    }

    /// Commit every claim `agent` makes from now on: at `seq` 42, then 44
    /// and so on. A message ID sent again gets its first receipt again. Its
    /// heartbeats, which a claim sent again asks for, commit from `seq` 1001.
    pub fn commit_claims(&self, agent: &'static str) {
        let ids = Mutex::new(Vec::<String>::new());
        self.answer_claims(move |call| {
            let mut ids = ids.lock().unwrap();
            let at = ids.iter().position(|id| *id == call.0).unwrap_or_else(|| {
                ids.push(call.0.clone());
                ids.len() - 1
            });
            let body = claim_body(agent, 42 + 2 * at as i64, call);
            Ok(sign_receipt(&board_key(7).0, &body))
        });
        let seq = std::sync::atomic::AtomicI64::new(1001);
        *self.heartbeat_reply.lock().unwrap() = Some(Arc::new(move |call| {
            let (message_id, card, epoch, lease_ms) = call;
            let payload = match lease_ms {
                Some(l) => json!({ "lease_ms": l }),
                None => json!({}),
            };
            let envelope = json!({
                "v": 1, "board": B, "message_id": message_id, "sender": agent,
                "recipient": "@board", "kind": "card.heartbeat",
                "card": { "id": card, "lease_epoch": epoch }, "payload": payload
            });
            let mut body =
                receipt_body(seq.fetch_add(2, Ordering::SeqCst), &envelope, &other_prev());
            body["card"] = json!({ "id": card, "generation": 4, "lease_epoch": epoch });
            Ok(sign_receipt(&board_key(7).0, &body))
        }));
    }

    pub fn inbox_calls(&self) -> usize {
        self.inbox_calls.load(Ordering::SeqCst)
    }
}

impl BoardApi for FakeBoard {
    fn inbox(&self, limit: Option<u32>) -> BoxFut<'_, Result<InboxPage, ApiError>> {
        Box::pin(async move {
            self.inbox_calls.fetch_add(1, Ordering::SeqCst);
            *self.last_limit.lock().unwrap() = limit;
            self.called.notify_waiters();
            if let Some(e) = self.inbox_error.lock().unwrap().clone() {
                return Err(e);
            }
            // Like the board: at most `limit` items.
            let mut page = self
                .page
                .lock()
                .unwrap()
                .clone()
                .ok_or_else(|| ApiError::Transport("no page".into()))?;
            if let Some(limit) = limit {
                page.items.truncate(limit as usize);
            }
            Ok(page)
        })
    }

    fn ack<'a>(&'a self, epoch: &'a str, through: i64) -> BoxFut<'a, Result<AckOutput, ApiError>> {
        Box::pin(async move {
            self.acks.fetch_add(1, Ordering::SeqCst);
            Ok(AckOutput {
                epoch: epoch.into(),
                cursor: through,
            })
        })
    }

    fn ready(&self, _limit: Option<u32>) -> BoxFut<'_, Result<Vec<ReadyCard>, ApiError>> {
        Box::pin(async { Ok(vec![]) })
    }

    fn claim<'a>(
        &'a self,
        message_id: &'a str,
        card_id: &'a str,
        generation: i64,
        lease_ms: Option<u64>,
    ) -> BoxFut<'a, Result<Receipt, ApiError>> {
        Box::pin(async move {
            let call: ClaimCall = (message_id.into(), card_id.into(), generation, lease_ms);
            self.claims.lock().unwrap().push(call.clone());
            let reply = self.claim_reply.lock().unwrap().clone();
            match reply {
                Some(f) => f(&call).and_then(|v| Receipt::from_value(&v)),
                None => Err(ApiError::Transport("not faked".into())),
            }
        })
    }

    fn heartbeat<'a>(
        &'a self,
        message_id: &'a str,
        card_id: &'a str,
        lease_epoch: i64,
        lease_ms: Option<u64>,
    ) -> BoxFut<'a, Result<Receipt, ApiError>> {
        Box::pin(async move {
            let call: HeartbeatCall = (message_id.into(), card_id.into(), lease_epoch, lease_ms);
            self.heartbeats.lock().unwrap().push(call.clone());
            let reply = self.heartbeat_reply.lock().unwrap().clone();
            match reply {
                Some(f) => f(&call).and_then(|v| Receipt::from_value(&v)),
                None => Err(ApiError::Transport("not faked".into())),
            }
        })
    }
}

/// Hands out one fake board for every home and agent, and records the
/// homes asked for.
pub struct FakeFactory {
    pub board: Arc<FakeBoard>,
    pub homes: Mutex<Vec<String>>,
}

impl FakeFactory {
    pub fn new(board: Arc<FakeBoard>) -> Arc<FakeFactory> {
        Arc::new(FakeFactory {
            board,
            homes: Mutex::new(vec![]),
        })
    }
}

impl ApiFactory for FakeFactory {
    fn api(&self, home: &str, _board: &str, _agent: &AgentConfig) -> Arc<dyn BoardApi> {
        self.homes.lock().unwrap().push(home.to_owned());
        self.board.clone()
    }
}

/// Records every dispatched item as (agent, epoch, dseq).
#[derive(Default)]
pub struct Recorder {
    pub lines: Mutex<Vec<(String, String, i64)>>,
    pub fail: Mutex<bool>,
}

impl Recorder {
    pub fn dseqs(&self) -> Vec<i64> {
        self.lines.lock().unwrap().iter().map(|l| l.2).collect()
    }
}

impl Dispatcher for Recorder {
    fn deliver<'a>(
        &'a self,
        to: Recipient<'a>,
        items: &'a [InboxItem],
    ) -> BoxFut<'a, Result<(), DispatchError>> {
        Box::pin(async move {
            if *self.fail.lock().unwrap() {
                return Err(DispatchError::from("dispatcher down".to_owned()));
            }
            let mut lines = self.lines.lock().unwrap();
            for i in items {
                lines.push((to.agent.into(), to.epoch.into(), i.dseq));
            }
            Ok(())
        })
    }
}

/// Serves fixed home records per home, and counts fetches.
#[derive(Default)]
pub struct FakeFetcher {
    pub records: Mutex<HashMap<String, Result<String, String>>>,
    pub fetched: Mutex<Vec<String>>,
}

impl FakeFetcher {
    pub fn serve(&self, home: &str, record: Result<String, String>) {
        self.records.lock().unwrap().insert(home.into(), record);
    }

    pub fn fetched(&self) -> Vec<String> {
        self.fetched.lock().unwrap().clone()
    }
}

impl HomeFetcher for FakeFetcher {
    fn fetch_record<'a>(
        &'a self,
        home: &'a str,
        _board: &'a str,
        _key: &'a str,
    ) -> BoxFut<'a, Result<String, String>> {
        Box::pin(async move {
            self.fetched.lock().unwrap().push(home.to_owned());
            self.records
                .lock()
                .unwrap()
                .get(home)
                .cloned()
                .unwrap_or_else(|| Err(format!("no record at {home}")))
        })
    }
}

/// The key_id of the test board key, `board_key(7)`.
pub fn test_key() -> String {
    board_key(7).1
}

/// A board key: the signing key and its key_id.
pub fn board_key(seed: u8) -> (SigningKey, String) {
    let k = SigningKey::from_bytes(&[seed; 32]);
    let id = format!("ed25519:{}", b64url(&k.verifying_key().to_bytes()));
    (k, id)
}

fn canonical(text: &str) -> String {
    jcs::canonicalize(&jcs::parse_plain(text.as_bytes()).unwrap()).unwrap()
}

/// A home record of board [`B`] signed by `k` (section 12.3).
pub fn home_record(k: &SigningKey, key: &str, home: &str, since: i64) -> String {
    home_record_of(k, key, B, home, since)
}

/// A home record of `board` signed by `k`.
pub fn home_record_of(k: &SigningKey, key: &str, board: &str, home: &str, since: i64) -> String {
    let body = json!({
        "v": 1, "board": board, "key": key, "home": home, "since": since,
        "issued_at": 1_797_035_468_174_i64
    });
    let mut msg = HOME_DOMAIN.to_vec();
    msg.extend_from_slice(canonical(&body.to_string()).as_bytes());
    let mut signed = body;
    signed["sig"] = json!(b64url(&k.sign(&msg).to_bytes()));
    canonical(&signed.to_string())
}
