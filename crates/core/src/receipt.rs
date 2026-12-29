//! Receipts (spec/v1.md section 8): build, sign inside the transaction, verify a chain.

use crate::json::{as_int, canonical, get, get_str, hash, n, obj, s, sha_hex};
use crate::{Host, HostError};
use caravanserai_jcs::Value;
use ed25519_dalek::{Signature, Signer as _, SigningKey, VerifyingKey};

/// Domain prefix for receipt signatures (section 8.3).
pub const RECEIPT_DOMAIN: &[u8] = b"caravanserai/1 receipt\n";

/// The receipt signer interface (section 14). Signing MUST be synchronous.
pub trait Signer {
    /// `ed25519:` + canonical base64url of the 32-byte public key.
    fn key_id(&self) -> String;
    /// Ed25519 signature over `message` with the board key. `host` is the
    /// host of the write being signed, for signers that delegate to it. An
    /// `Err` fails the write, so the host rolls the transaction back.
    fn sign(&self, host: &mut dyn Host, message: &[u8]) -> Result<[u8; 64], HostError>;
}

/// A board key held in memory: the standalone default.
pub struct Ed25519Signer {
    key: SigningKey,
    key_id: String,
}

impl Ed25519Signer {
    /// From a 32-byte secret seed. The board key signs receipts,
    /// home records and move exports only; it MUST NOT be an iroh endpoint
    /// key or an agent key (section 8.3).
    pub fn from_seed(seed: &[u8; 32]) -> Self {
        let key = SigningKey::from_bytes(seed);
        let key_id = format!("ed25519:{}", b64url(&key.verifying_key().to_bytes()));
        Ed25519Signer { key, key_id }
    }
}

impl Signer for Ed25519Signer {
    fn key_id(&self) -> String {
        self.key_id.clone()
    }
    fn sign(&self, _host: &mut dyn Host, message: &[u8]) -> Result<[u8; 64], HostError> {
        Ok(self.key.sign(message).to_bytes())
    }
}

/// A board key the host holds (section 14 "Receipt signer"): each receipt is
/// signed through [`Host::sign`], and the core checks the signature against
/// the board's public key before it stores the receipt.
pub struct HostSigner {
    key: VerifyingKey,
    key_id: String,
}

impl HostSigner {
    /// From a board key id (`ed25519:` + canonical base64url of 32 bytes, as
    /// [`Signer::key_id`] returns). `None` if it is malformed or a key that
    /// section 8.5 refuses: not a point on the curve, not canonically
    /// encoded, or weak (of small order).
    pub fn from_key_id(key_id: &str) -> Option<Self> {
        Some(HostSigner {
            key: usable_key(key_id)?,
            key_id: key_id.to_owned(),
        })
    }
}

impl Signer for HostSigner {
    fn key_id(&self) -> String {
        self.key_id.clone()
    }
    fn sign(&self, host: &mut dyn Host, message: &[u8]) -> Result<[u8; 64], HostError> {
        let sig = host.sign(message)?;
        self.key
            .verify_strict(message, &Signature::from_bytes(&sig))
            .map_err(|_| HostError("host signature does not verify under the board key".into()))?;
        Ok(sig)
    }
}

/// RFC 4648 base64url without padding. Unused low bits are zero, so the
/// output is canonical.
pub fn b64url(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let v = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        for i in 0..=chunk.len() {
            out.push(A[((v >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// Decode canonical base64url; refuses padding, foreign characters and
/// non-zero unused bits (section 2).
pub fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let val = |c: u8| match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    };
    if s.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    for chunk in s.as_bytes().chunks(4) {
        let mut v = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            v |= (val(c)? as u32) << (18 - 6 * i);
        }
        let bytes = chunk.len() - 1;
        let unused = v & ((1 << (24 - 8 * bytes)) - 1);
        if unused != 0 {
            return None;
        }
        out.extend_from_slice(&v.to_be_bytes()[1..=bytes]);
    }
    Some(out)
}

/// The card member of a receipt: the card after the write.
#[derive(Debug, Clone, PartialEq)]
pub struct ReceiptCard {
    pub id: String,
    pub generation: i64,
    pub lease_epoch: i64,
}

pub struct ReceiptInput<'a> {
    pub board: &'a str,
    pub seq: i64,
    pub sender: &'a str,
    pub message_id: &'a str,
    pub envelope: &'a str,
    pub prev: &'a str,
    pub card: Option<ReceiptCard>,
    pub committed_at: i64,
}

/// Build and sign a receipt. Returns `(canonical receipt with sig, receipt hash)`.
pub fn build(
    input: ReceiptInput<'_>,
    signer: &dyn Signer,
    host: &mut dyn Host,
) -> Result<(String, String), HostError> {
    let card = input.card.map(|c| {
        obj([
            ("id", s(&c.id)),
            ("generation", n(c.generation)),
            ("lease_epoch", n(c.lease_epoch)),
        ])
    });
    let body = obj([
        ("v", n(crate::VERSION)),
        ("board", s(input.board)),
        ("seq", n(input.seq)),
        ("sender", s(input.sender)),
        ("message_id", s(input.message_id)),
        ("envelope", s(input.envelope)),
        ("prev", s(input.prev)),
        ("card", card),
        ("committed_at", n(input.committed_at)),
        ("key", s(&signer.key_id())),
    ]);
    let receipt_hash = hash(&body);
    let mut msg = RECEIPT_DOMAIN.to_vec();
    msg.extend_from_slice(canonical(&body).as_bytes());
    let sig = b64url(&signer.sign(host, &msg)?);
    let Value::Object(mut members) = body else {
        unreachable!()
    };
    members.push(("sig".to_owned(), Value::String(sig)));
    Ok((canonical(&Value::Object(members)), receipt_hash))
}

fn without_sig(r: &Value) -> Value {
    match r {
        Value::Object(m) => Value::Object(m.iter().filter(|(k, _)| k != "sig").cloned().collect()),
        other => other.clone(),
    }
}

/// The key that `key_id` names, if section 8.5 lets a verifier use it: a
/// point on the curve, canonically encoded, not of small order.
pub(crate) fn usable_key(key_id: &str) -> Option<VerifyingKey> {
    let bytes: [u8; 32] = key_id
        .strip_prefix("ed25519:")
        .and_then(b64url_decode)
        .and_then(|b| b.try_into().ok())?;
    // y must be below p = 2^255 - 19, which is ed ff .. ff 7f in these bytes.
    // Neither `from_bytes` nor `verify_strict` looks at that. An x of 0 with
    // its sign bit set needs no test here: both such points are weak.
    let y_below_p =
        bytes[31] & 0x7f != 0x7f || bytes[1..31].iter().any(|b| *b != 0xff) || bytes[0] < 0xed;
    let key = VerifyingKey::from_bytes(&bytes).ok()?;
    (y_below_p && !key.is_weak()).then_some(key)
}

/// Whether `sig` (canonical base64url) is a strict Ed25519 signature
/// (section 8.5) over `message` by the key `key_id` names. `message` starts
/// with its domain prefix.
pub fn verify_sig(key_id: &str, message: &[u8], sig: &str) -> bool {
    usable_key(key_id).is_some_and(|key| verify_with(&key, message, sig))
}

/// [`verify_sig`], with a key that [`usable_key`] gave.
pub(crate) fn verify_with(key: &VerifyingKey, message: &[u8], sig: &str) -> bool {
    b64url_decode(sig)
        .and_then(|b| b.try_into().ok())
        .is_some_and(|sig| {
            key.verify_strict(message, &Signature::from_bytes(&sig))
                .is_ok()
        })
}

/// The checks of section 8.5 over receipts `1..n`, fed one at a time, so a
/// long chain is verified without holding all of it parsed.
pub(crate) struct ChainVerifier<'a> {
    board_key: &'a str,
    key: VerifyingKey,
    /// Receipts seen so far.
    count: usize,
    /// The board the first receipt names.
    board: Option<String>,
    /// The hash of the last receipt, which the next one's `prev` must hold.
    head: String,
    /// The failure to report: the lowest check, then the earliest receipt.
    failed: Option<(u8, String)>,
}

impl<'a> ChainVerifier<'a> {
    pub fn new(board_key: &'a str) -> Result<Self, (u8, String)> {
        Ok(ChainVerifier {
            board_key,
            key: usable_key(board_key)
                .ok_or((1, "the board key is not a usable key_id".to_owned()))?,
            count: 0,
            board: None,
            head: format!("sha256:{}", "0".repeat(64)),
            failed: None,
        })
    }

    /// Check the next receipt; check 7 only when the hash of its stored
    /// envelope is given. Returns the receipt's own hash (section 8.2).
    pub fn push(&mut self, receipt: &Value, envelope: Option<&str>) -> String {
        self.count += 1;
        if self.count == 1 {
            self.board = get_str(receipt, "board").map(str::to_owned);
        }
        let body = canonical(&without_sig(receipt));
        if let Err(failure) = self.check(receipt, &body, envelope)
            && self.failed.as_ref().is_none_or(|(c, _)| failure.0 < *c)
        {
            self.failed = Some(failure);
        }
        self.head = format!("sha256:{}", sha_hex(body.as_bytes()));
        self.head.clone()
    }

    /// The first check one receipt fails, in section 8.5 order.
    fn check(&self, r: &Value, body: &str, envelope: Option<&str>) -> Result<(), (u8, String)> {
        let n = self.count;
        if get_str(r, "key") != Some(self.board_key) {
            return Err((1, format!("receipt {n}: key is not the board key")));
        }
        if get(r, "v").and_then(as_int) != Some(1) {
            return Err((2, format!("receipt {n}: v is not 1")));
        }
        if self.board.is_none() || get_str(r, "board") != self.board.as_deref() {
            return Err((2, format!("receipt {n}: board differs")));
        }
        let seq = get(r, "seq").and_then(as_int);
        let linked = get_str(r, "prev") == Some(self.head.as_str());
        if n == 1 {
            if seq != Some(1) || !linked {
                return Err((3, "receipt 1: seq is not 1 or prev is not zero".to_owned()));
            }
        } else if seq != Some(n as i64) {
            return Err((4, format!("receipt {n}: seq is {seq:?}")));
        } else if !linked {
            return Err((5, format!("receipt {n}: prev does not match")));
        }
        let mut msg = RECEIPT_DOMAIN.to_vec();
        msg.extend_from_slice(body.as_bytes());
        if !get_str(r, "sig").is_some_and(|sig| verify_with(&self.key, &msg, sig)) {
            return Err((6, format!("receipt {n}: bad signature")));
        }
        if envelope.is_some() && get_str(r, "envelope") != envelope {
            return Err((7, format!("receipt {n}: envelope hash does not match")));
        }
        Ok(())
    }

    /// The result over every receipt pushed.
    pub fn finish(self) -> Result<(), (u8, String)> {
        self.failed.map_or(Ok(()), Err)
    }
}

/// Verify receipts `1..n` against a trusted board key (section 8.5, checks 1
/// to 6; check 7 when `envelopes` is given: one for each receipt, in order).
/// Returns the failing check number and a reason: the first check, in
/// section 8.5 order, that any receipt fails.
pub fn verify_chain(
    receipts: &[Value],
    board_key: &str,
    envelopes: Option<&[Value]>,
) -> Result<(), (u8, String)> {
    let mut chain = ChainVerifier::new(board_key)?;
    for (i, r) in receipts.iter().enumerate() {
        // A receipt with no envelope to match fails check 7.
        let envelope = envelopes.map(|e| e.get(i).map(hash).unwrap_or_default());
        chain.push(r, envelope.as_deref());
    }
    chain.finish()?;
    // Last, so a receipt that fails a lower check is reported first.
    if envelopes.is_some_and(|e| e.len() != receipts.len()) {
        return Err((7, "there are more envelopes than receipts".to_owned()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_round_trip_and_canonical() {
        for len in 0..40 {
            let bytes: Vec<u8> = (0..len as u8).map(|b| b.wrapping_mul(37)).collect();
            let s = b64url(&bytes);
            assert_eq!(b64url_decode(&s).as_deref(), Some(bytes.as_slice()));
        }
        assert_eq!(b64url_decode("AB"), None, "non-zero unused bits");
        assert_eq!(b64url_decode("AA=="), None, "padding");
        assert_eq!(b64url_decode("A"), None);
        assert_eq!(b64url(&[0; 32]).len(), 43);
        assert_eq!(b64url(&[0; 64]).len(), 86);
    }
}
