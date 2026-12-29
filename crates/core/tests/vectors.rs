//! Runs the shared vectors of signed objects in spec/vectors: signatures,
//! receipts, home records and federation frames. Each test collects every
//! vector whose verdict differs and names them all.

mod common;

use caravanserai_core::federation::{
    FrameType, MachineKey, QueryTool, Request, Seen, check_received, check_reply, forward_body,
    frame,
};
use caravanserai_core::jcs::{self, Value};
use caravanserai_core::{
    Board, Ed25519Signer, HomeChoice, HostSigner, Signer, b64url, choose_home, verify_chain,
    verify_home_record, verify_sig,
};
use common::{Fixture, TestHost, get, num, parse, text, tx};
use sha2::{Digest, Sha256};

/// The time of the vectors: `committed_at` of the first receipt.
const T0: i64 = 1_797_035_468_174;

fn load(name: &str) -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../spec/vectors/").to_owned() + name;
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
    jcs::parse(&bytes).unwrap()
}

/// A list of the file or of a vector. A test over no vectors proves nothing,
/// so the lists of a file come from [`vectors`].
fn list<'a>(v: &'a Value, name: &str) -> &'a [Value] {
    match get(v, &[name]) {
        Value::Array(items) => items,
        other => panic!("{name}: {other:?}"),
    }
}

fn vectors<'a>(doc: &'a Value, name: &str) -> &'a [Value] {
    let items = list(doc, name);
    assert!(!items.is_empty(), "no {name}");
    items
}

fn vector<'a>(doc: &'a Value, id: &str) -> &'a Value {
    vectors(doc, "vectors")
        .iter()
        .find(|v| s(v, "id") == id)
        .unwrap_or_else(|| panic!("no vector {id}"))
}

fn s<'a>(v: &'a Value, name: &str) -> &'a str {
    text(get(v, &[name]))
}

/// A member that may be absent.
fn maybe<'a>(v: &'a Value, name: &str) -> Option<&'a Value> {
    Some(get(v, &[name])).filter(|m| **m != Value::Null)
}

fn valid(v: &Value) -> bool {
    match get(v, &["valid"]) {
        Value::Bool(b) => *b,
        other => panic!("{}: valid is {other:?}", s(v, "id")),
    }
}

/// The check a vector must fail, `None` for a valid one.
fn check(v: &Value) -> Option<i64> {
    let check = maybe(v, "check").map(num);
    assert_eq!(check.is_none(), valid(v), "{}", s(v, "id"));
    check
}

/// The JSON texts of a list, read as a receiver reads them.
fn parsed(texts: &[Value]) -> Vec<Value> {
    texts
        .iter()
        .map(|t| jcs::parse_plain(text(t).as_bytes()).unwrap())
        .collect()
}

/// Compares verdicts, and fails at the end with all that differ.
#[derive(Default)]
struct Report(Vec<String>);

impl Report {
    fn compare<T: PartialEq + std::fmt::Debug>(&mut self, v: &Value, got: T, want: T) {
        if got != want {
            self.0
                .push(format!("{}: got {got:?}, want {want:?}", s(v, "id")));
        }
    }

    fn finish(self) {
        assert!(self.0.is_empty(), "\n{}", self.0.join("\n"));
    }
}

/// The seed of a test key (spec/vectors/README.md): public on purpose.
fn seed(label: &str) -> [u8; 32] {
    Sha256::digest(label).into()
}

#[test]
fn keys() {
    let mut report = Report::default();
    for v in vectors(&load("signatures.json"), "keys") {
        let usable = HostSigner::from_key_id(s(v, "key")).is_some();
        report.compare(v, usable, valid(v));
    }
    report.finish();
}

#[test]
fn signatures() {
    let doc = load("signatures.json");
    let signers = vectors(&doc, "signers");
    for signer in signers {
        let key = Ed25519Signer::from_seed(&seed(s(signer, "label"))).key_id();
        assert_eq!(key, s(signer, "key"), "{}", s(signer, "name"));
    }
    let mut report = Report::default();
    for v in vectors(&doc, "vectors") {
        let message = s(v, "message").as_bytes();
        let ok = verify_sig(s(v, "key"), message, s(v, "sig"));
        report.compare(v, ok, valid(v));
        // Ed25519 has no random part, so a signer must give the same bytes.
        if let Some(name) = maybe(v, "signer") {
            let signer = signers.iter().find(|k| get(k, &["name"]) == name).unwrap();
            let sig = Ed25519Signer::from_seed(&seed(s(signer, "label")))
                .sign(&mut TestHost::new(), message)
                .unwrap();
            assert_eq!(b64url(&sig), s(v, "sig"), "{}", s(v, "id"));
        }
    }
    report.finish();
}

#[test]
fn receipts() {
    let mut report = Report::default();
    for v in vectors(&load("receipts.json"), "vectors") {
        let receipts = parsed(list(v, "receipts"));
        let envelopes = maybe(v, "envelopes").map(|_| parsed(list(v, "envelopes")));
        let got = verify_chain(&receipts, s(v, "key"), envelopes.as_deref());
        report.compare(v, got.err().map(|(n, _)| i64::from(n)), check(v));
    }
    report.finish();
}

#[test]
fn homes() {
    let doc = load("homes.json");
    let mut report = Report::default();
    for v in vectors(&doc, "vectors") {
        let reason = maybe(v, "reason").map(text);
        assert_eq!(reason.is_none(), valid(v), "{}", s(v, "id"));
        let got = verify_home_record(s(v, "record"), s(v, "key"), s(v, "board"));
        report.compare(v, got.err().as_deref(), reason);
    }
    for v in vectors(&doc, "choices") {
        let records = list(v, "records").iter().map(text);
        let choice = choose_home(records, s(v, "key"), s(v, "board"));
        let got = match &choice {
            HomeChoice::Home(r) => ("home", Some(r.home.as_str())),
            HomeChoice::None => ("none", None),
            HomeChoice::Fork(..) => ("fork", None),
        };
        report.compare(v, got, (s(v, "choice"), maybe(v, "home").map(text)));
    }
    report.finish();
}

/// What the daemon does with a frame it receives: the checks of section 12.5
/// in the core, with the table of seen ids between them.
fn receive(v: &Value) -> Result<(), u8> {
    let now = num(get(v, &["now"]));
    let mut seen = Seen::new();
    if maybe(v, "seen").is_some() {
        for pair in list(v, "seen") {
            assert!(seen.insert(s(pair, "from"), s(pair, "id"), now));
        }
    }
    let bytes = s(v, "frame").as_bytes();
    let frame = check_received(bytes, s(v, "me"), s(v, "connection"), now).map_err(|d| d.check)?;
    if !seen.insert(&frame.from, &frame.id, now) {
        return Err(6);
    }
    let Some(sent) = maybe(v, "sent") else {
        return Ok(());
    };
    let request = Request {
        kind: match s(sent, "type") {
            "forward" => FrameType::Forward,
            "query" => FrameType::Query,
            other => panic!("{other} is not a request"),
        },
        to: s(sent, "to"),
        board: s(sent, "board"),
        id: s(sent, "id"),
        tool: maybe(sent, "tool").map(|t| QueryTool::parse(text(t)).unwrap()),
    };
    check_reply(&frame, &request, s(sent, "board_key")).map_err(|d| d.check)
}

#[test]
fn frames() {
    let mut report = Report::default();
    for v in vectors(&load("frames.json"), "vectors") {
        report.compare(v, receive(v).err().map(i64::from), check(v));
    }
    report.finish();
}

/// The generator writes the valid vectors without this crate. A board and a
/// machine with the same keys must make the same bytes.
#[test]
fn the_core_makes_the_valid_vectors() {
    let doc = load("receipts.json");
    let chain = vector(&doc, "chain");
    let mut f = Fixture {
        host: TestHost::new(),
        board: Board::new(
            common::BOARD_ID,
            Ed25519Signer::from_seed(&seed("caravanserai/1 test key board")),
        )
        .unwrap(),
        receipts: Vec::new(),
        wake: Vec::new(),
    };
    let board = &f.board;
    tx(&mut f.host, |h| board.init(h, &[7; 16])).unwrap();
    f.host.allow("alice", "bob", "message");
    f.host.allow("alice", "@board", "card.create");
    f.host.allow("bob", "@board", "card.claim");
    f.host.allow("bob", "alice", "message");
    let envelopes = parsed(list(chain, "envelopes"));
    let receipts = list(chain, "receipts");
    assert_eq!(envelopes.len(), receipts.len());
    for (i, (envelope, want)) in envelopes.iter().zip(receipts).enumerate() {
        f.host.now = T0 + 1000 * i as i64;
        let got = f.send_value(s(envelope, "sender"), envelope);
        assert_eq!(got.receipt(), text(want), "receipt {}", i + 1);
    }

    f.host.now = T0;
    let homes = load("homes.json");
    let want = s(vector(&homes, "https"), "record");
    let home = format!("https://a.example/boards/{}", common::BOARD_ID);
    let board = &f.board;
    let got = tx(&mut f.host, |h| board.home_record(h, &home)).unwrap();
    assert_eq!(got, want);

    let frames = load("frames.json");
    let want = s(vector(&frames, "forward"), "frame");
    let machine = MachineKey::from_seed(&seed("caravanserai/1 test key peer machine"));
    let sent = parse(want);
    let got = machine.sign(frame(
        FrameType::Forward,
        machine.key_id(),
        s(&sent, "to"),
        s(&sent, "board"),
        s(&sent, "id"),
        forward_body("alice", envelopes[0].clone()),
    ));
    assert_eq!(got, want);
}
