//! Host-signer mode (spec/v1.md sections 8.3 and 14 "Receipt signer"): the
//! host holds the board key, and the core checks each signature before it
//! stores the receipt.

mod common;

use caravanserai_core::jcs::Value;
use caravanserai_core::{
    Approval, Board, EXPORT_DOMAIN, Ed25519Signer, Error, Host, HostError, HostSigner,
    RECEIPT_DOMAIN, Sent, Signer, Sql, b64url, verify_chain,
};
use common::*;
use ed25519_dalek::{Signer as _, SigningKey};

const A: &str = "alice";
const B: &str = "bob";

enum Mode {
    /// Sign with this key.
    Key(SigningKey),
    /// Return these bytes as the signature.
    Fixed([u8; 64]),
    /// Fail the request.
    Fail,
}

struct SigningHost {
    inner: TestHost,
    mode: Mode,
    /// Every message the core asked to sign.
    asked: Vec<Vec<u8>>,
}

impl Host for SigningHost {
    fn sql(&mut self, s: &str, p: &[Sql]) -> Result<Vec<Vec<Sql>>, HostError> {
        self.inner.sql(s, p)
    }
    fn now(&mut self) -> i64 {
        self.inner.now()
    }
    fn edge(&mut self, s: &str, r: &str, a: &str) -> bool {
        self.inner.edge(s, r, a)
    }
    fn admit(
        &mut self,
        a: &caravanserai_core::Admission,
    ) -> Result<(), caravanserai_core::Limited> {
        self.inner.admit(a)
    }
    fn approve(&mut self, v: &Value) -> Approval {
        self.inner.approve(v)
    }
    fn sign(&mut self, message: &[u8]) -> Result<[u8; 64], HostError> {
        self.asked.push(message.to_vec());
        match &self.mode {
            Mode::Key(k) => Ok(k.sign(message).to_bytes()),
            Mode::Fixed(sig) => Ok(*sig),
            Mode::Fail => Err(HostError("signer unavailable".to_owned())),
        }
    }
}

fn key_id(seed: &[u8; 32]) -> String {
    Ed25519Signer::from_seed(seed).key_id()
}

fn setup(mode: Mode) -> (Board<HostSigner>, SigningHost) {
    let board = Board::new(
        BOARD_ID,
        HostSigner::from_key_id(&key_id(&[7; 32])).unwrap(),
    )
    .unwrap();
    let mut host = SigningHost {
        inner: TestHost::new(),
        mode,
        asked: Vec::new(),
    };
    host.inner.allow(A, B, "message");
    in_tx(&mut host, |h| board.init(h, &[7; 16])).unwrap();
    (board, host)
}

fn in_tx<T>(
    host: &mut SigningHost,
    f: impl FnOnce(&mut SigningHost) -> Result<T, Error>,
) -> Result<T, Error> {
    host.inner.db.execute_batch("BEGIN").unwrap();
    let r = f(host);
    host.inner
        .db
        .execute_batch(if r.is_ok() { "COMMIT" } else { "ROLLBACK" })
        .unwrap();
    r
}

fn send(board: &Board<HostSigner>, host: &mut SigningHost, id: &str) -> Result<Sent, Error> {
    let e = parse(&env(id, B, "message", "", r#"{"text":"hi"}"#));
    in_tx(host, |h| board.send(h, A, &e))
}

fn count(host: &mut SigningHost, table: &str) -> i64 {
    host.inner
        .sql(&format!("SELECT count(*) FROM {table}"), &[])
        .unwrap()[0][0]
        .int()
        .unwrap()
}

fn assert_nothing_stored(host: &mut SigningHost) {
    for table in ["receipts", "messages", "deliveries"] {
        assert_eq!(count(host, table), 0, "{table}");
    }
}

#[test]
fn a_good_host_signature_commits_and_verifies() {
    let (board, mut host) = setup(Mode::Key(SigningKey::from_bytes(&[7; 32])));
    let mut receipts = Vec::new();
    for id in ["m1", "m2"] {
        match send(&board, &mut host, id).unwrap() {
            Sent::Committed(c) => receipts.push(parse(&c.receipt)),
            other => panic!("{other:?}"),
        }
    }
    let key = board.signer().key_id();
    assert_eq!(get(&receipts[0], &["key"]), &Value::String(key.clone()));
    verify_chain(&receipts, &key, None).unwrap();
    assert_eq!(host.asked.len(), 2);
    assert!(host.asked.iter().all(|m| m.starts_with(RECEIPT_DOMAIN)));
    assert_eq!(count(&mut host, "receipts"), 2);
}

#[test]
fn host_signed_receipts_match_seed_signed_receipts() {
    // Ed25519 is deterministic: the same key held by the host or by the core
    // yields the same receipt bytes.
    let (board, mut host) = setup(Mode::Key(SigningKey::from_bytes(&[7; 32])));
    let Sent::Committed(by_host) = send(&board, &mut host, "m1").unwrap() else {
        panic!()
    };
    let mut f = Fixture::new();
    f.host.allow(A, B, "message");
    let by_seed = f.send(A, &env("m1", B, "message", "", r#"{"text":"hi"}"#));
    assert_eq!(by_host.receipt, by_seed.receipt());
}

#[test]
fn a_host_signer_signs_an_export_that_another_home_takes() {
    const NEW: &str = "https://new.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    let (board, mut host) = setup(Mode::Key(SigningKey::from_bytes(&[7; 32])));
    send(&board, &mut host, "m1").unwrap();
    in_tx(&mut host, |h| board.move_to(h, NEW, None)).unwrap();
    let dump = in_tx(&mut host, |h| board.export(h)).unwrap();
    assert!(host.asked.last().unwrap().starts_with(EXPORT_DOMAIN));

    let (board, mut new_home) = setup(Mode::Key(SigningKey::from_bytes(&[7; 32])));
    in_tx(&mut new_home, |h| board.import(h, &dump, NEW)).unwrap();
    assert_eq!(count(&mut new_home, "messages"), 2);

    // A signer that fails, or signs with another key, gives no export.
    for mode in [Mode::Fail, Mode::Key(SigningKey::from_bytes(&[9; 32]))] {
        host.mode = mode;
        assert!(matches!(
            in_tx(&mut host, |h| board.export(h)),
            Err(Error::Host(_))
        ));
    }
}

#[test]
fn a_signature_by_another_key_rolls_back() {
    let (board, mut host) = setup(Mode::Key(SigningKey::from_bytes(&[9; 32])));
    match send(&board, &mut host, "m1") {
        Err(Error::Host(HostError(msg))) => assert!(msg.contains("does not verify"), "{msg}"),
        other => panic!("{other:?}"),
    }
    assert_nothing_stored(&mut host);
}

#[test]
fn a_garbage_signature_rolls_back() {
    for sig in [[0u8; 64], [0xff; 64]] {
        let (board, mut host) = setup(Mode::Fixed(sig));
        assert!(matches!(send(&board, &mut host, "m1"), Err(Error::Host(_))));
        assert_nothing_stored(&mut host);
    }
}

#[test]
fn a_host_signer_error_rolls_back() {
    let (board, mut host) = setup(Mode::Fail);
    match send(&board, &mut host, "m1") {
        Err(Error::Host(HostError(msg))) => assert_eq!(msg, "signer unavailable"),
        other => panic!("{other:?}"),
    }
    assert_nothing_stored(&mut host);
}

#[test]
fn a_host_without_a_signer_fails_the_write() {
    // TestHost keeps the default `sign`, which has no signer.
    let board = Board::new(
        BOARD_ID,
        HostSigner::from_key_id(&key_id(&[7; 32])).unwrap(),
    )
    .unwrap();
    let mut host = TestHost::new();
    host.allow(A, B, "message");
    tx(&mut host, |h| board.init(h, &[7; 16])).unwrap();
    let e = parse(&env("m1", B, "message", "", "{}"));
    assert!(matches!(
        tx(&mut host, |h| board.send(h, A, &e)),
        Err(Error::Host(_))
    ));
    let n = host.sql("SELECT count(*) FROM receipts", &[]).unwrap()[0][0].int();
    assert_eq!(n, Some(0));
}

#[test]
fn malformed_key_ids_are_refused() {
    let good = key_id(&[7; 32]);
    assert!(HostSigner::from_key_id(&good).is_some());
    let mut identity = [0u8; 32];
    identity[0] = 1; // the identity point: a weak key
    let mut high_y = [0xff; 32]; // y = 3 written as p + 3
    high_y[0] = 0xf0;
    high_y[31] = 0x7f;
    for bad in [
        String::new(),
        good.trim_start_matches("ed25519:").to_owned(),
        good.replace("ed25519:", "ed448:"),
        format!("{good}A"),
        format!("ed25519:{}", b64url(&[7; 31])),
        format!("ed25519:{}", b64url(&[7; 33])),
        format!("ed25519:{}=", &good["ed25519:".len()..]),
        format!("ed25519:{}", b64url(&identity)),
        format!("ed25519:{}", b64url(&high_y)),
    ] {
        assert!(HostSigner::from_key_id(&bad).is_none(), "{bad:?}");
    }
}
