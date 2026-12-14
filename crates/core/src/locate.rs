//! Finding a board's home from outside it (spec/v1.md sections 12.2 and
//! 12.3): parsing a board ticket, checking a home record against the board
//! key, and picking the current home from the records a reader holds.
//!
//! Nothing here touches a store. A daemon or any other client runs these on
//! what it was given (a ticket) and what homes served it (records).

use crate::envelope::{is_board_id, is_home_locator, is_key_id, locator_names_board};
use crate::home::HOME_DOMAIN;
use crate::json::{as_int, canonical, get, get_str};
use crate::receipt::b64url_decode;
use caravanserai_jcs::{self as jcs, Value};
use ed25519_dalek::{Signature, VerifyingKey};

/// The prefix of a version 1 board ticket.
pub const TICKET_PREFIX: &str = "caravanserai:1/";

/// A parsed board ticket (section 12.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ticket {
    /// The board ID.
    pub board: String,
    /// The board key: the trusted channel of section 8.5 check 1.
    pub key: String,
    /// The home locator. Only a hint: the newest valid home record wins.
    pub home: String,
}

impl Ticket {
    /// Parse `caravanserai:1/<board_id>?key=<key_id>&home=<locator>`.
    ///
    /// Values are percent-decoded. `key` and `home` are required, once
    /// each; other parameters are ignored. The home must be a home locator
    /// that can serve this board.
    pub fn parse(text: &str) -> Result<Ticket, String> {
        let rest = text
            .strip_prefix(TICKET_PREFIX)
            .ok_or_else(|| format!("a ticket starts with {TICKET_PREFIX:?}"))?;
        let (board, query) = rest
            .split_once('?')
            .ok_or("a ticket needs a key and a home")?;
        if !is_board_id(board) {
            return Err("the board ID is malformed".into());
        }
        let (mut key, mut home) = (None, None);
        for pair in query.split('&') {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            let slot = match name {
                "key" => &mut key,
                "home" => &mut home,
                _ => continue,
            };
            if slot.is_some() {
                return Err(format!("{name} appears twice"));
            }
            *slot = Some(percent_decode(value).ok_or_else(|| format!("{name} is badly encoded"))?);
        }
        let key = key.ok_or("the ticket has no key")?;
        let home = home.ok_or("the ticket has no home")?;
        if !is_key_id(&key) {
            return Err("key is not a key_id".into());
        }
        if !is_home_locator(&home) {
            return Err("home is not a home locator".into());
        }
        if !locator_names_board(&home, board) {
            return Err("home names another board".into());
        }
        Ok(Ticket {
            board: board.to_owned(),
            key,
            home,
        })
    }
}

impl std::fmt::Display for Ticket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{TICKET_PREFIX}{}?key={}&home={}",
            self.board,
            percent_encode(&self.key),
            percent_encode(&self.home)
        )
    }
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Encode every byte but the RFC 3986 unreserved set.
fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// A home record that passed [`verify_home_record`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HomeRecord {
    pub board: String,
    pub home: String,
    pub since: i64,
    pub issued_at: i64,
    /// The record as it was served, for passing on (section 12.3).
    pub text: String,
}

const RECORD_MEMBERS: [&str; 7] = ["board", "home", "issued_at", "key", "sig", "since", "v"];

/// Check a home record (section 12.3) against the board key the reader
/// already trusts, and against the board it expects. Strict Ed25519, as in
/// section 8.5. `Err` says which check failed.
pub fn verify_home_record(text: &str, key: &str, board: &str) -> Result<HomeRecord, String> {
    let r = jcs::parse_plain(text.as_bytes()).map_err(|_| "not plain JSON")?;
    let Value::Object(members) = &r else {
        return Err("not an object".into());
    };
    let mut names: Vec<&str> = members.iter().map(|(k, _)| k.as_str()).collect();
    names.sort_unstable();
    if names != RECORD_MEMBERS {
        return Err("members".into());
    }
    if get(&r, "v").and_then(as_int) != Some(1) {
        return Err("v".into());
    }
    if get_str(&r, "key") != Some(key) {
        return Err("key is not the trusted board key".into());
    }
    if !is_board_id(board) || get_str(&r, "board") != Some(board) {
        return Err("board".into());
    }
    let home = get_str(&r, "home")
        .filter(|h| is_home_locator(h) && locator_names_board(h, board))
        .ok_or("home")?;
    let since = get(&r, "since")
        .and_then(as_int)
        .filter(|s| *s >= 1)
        .ok_or("since")?;
    let issued_at = get(&r, "issued_at")
        .and_then(as_int)
        .filter(|t| *t >= 0)
        .ok_or("issued_at")?;
    let vk: [u8; 32] = key
        .strip_prefix("ed25519:")
        .and_then(b64url_decode)
        .and_then(|b| b.try_into().ok())
        .ok_or("trusted key")?;
    let vk = VerifyingKey::from_bytes(&vk).map_err(|_| "trusted key")?;
    if vk.is_weak() {
        return Err("trusted key".into());
    }
    let sig: [u8; 64] = get_str(&r, "sig")
        .and_then(b64url_decode)
        .and_then(|b| b.try_into().ok())
        .ok_or("sig")?;
    let body = Value::Object(
        members
            .iter()
            .filter(|(k, _)| k != "sig")
            .cloned()
            .collect(),
    );
    let mut message = HOME_DOMAIN.to_vec();
    message.extend_from_slice(canonical(&body).as_bytes());
    vk.verify_strict(&message, &Signature::from_bytes(&sig))
        .map_err(|_| "sig")?;
    Ok(HomeRecord {
        board: board.to_owned(),
        home: home.to_owned(),
        since,
        issued_at,
        text: text.to_owned(),
    })
}

/// The current home, from every record a reader holds (section 12.3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HomeChoice {
    /// The valid record with the highest `since`.
    Home(HomeRecord),
    /// No record verified.
    None,
    /// Two valid records share the highest `since` and name different
    /// homes: the board key was used by two homes. Route to neither.
    Fork(HomeRecord, HomeRecord),
}

/// Pick the current home. Records that fail [`verify_home_record`] are
/// skipped.
pub fn choose_home<'a>(
    records: impl IntoIterator<Item = &'a str>,
    key: &str,
    board: &str,
) -> HomeChoice {
    let mut best: Option<HomeRecord> = None;
    let mut fork: Option<HomeRecord> = None;
    for text in records {
        let Ok(r) = verify_home_record(text, key, board) else {
            continue;
        };
        match &best {
            Some(b) if r.since < b.since => {}
            Some(b) if r.since == b.since => {
                if r.home != b.home {
                    fork = Some(r);
                }
            }
            _ => {
                best = Some(r);
                fork = None;
            }
        }
    }
    match (best, fork) {
        (None, _) => HomeChoice::None,
        (Some(b), Some(f)) => HomeChoice::Fork(b, f),
        (Some(b), None) => HomeChoice::Home(b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const B: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    const KEY: &str = "ed25519:O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik";

    fn ticket(q: &str) -> String {
        format!("caravanserai:1/{B}?{q}")
    }

    #[test]
    fn a_ticket_round_trips() {
        let home = format!("https://a.example/boards/{B}");
        let t = Ticket::parse(&ticket(&format!(
            "key={}&home={}",
            percent_encode(KEY),
            percent_encode(&home)
        )))
        .unwrap();
        assert_eq!(t.board, B);
        assert_eq!(t.key, KEY);
        assert_eq!(t.home, home);
        assert_eq!(Ticket::parse(&t.to_string()).unwrap(), t);
    }

    #[test]
    fn unencoded_values_and_extra_parameters_are_accepted() {
        let t = Ticket::parse(&ticket(&format!(
            "x=1&home=https://a.example/boards/{B}&key={KEY}"
        )))
        .unwrap();
        assert_eq!(t.home, format!("https://a.example/boards/{B}"));
    }

    #[test]
    fn bad_tickets_are_refused() {
        let home = format!("https://a.example/boards/{B}");
        for bad in [
            format!("caravanserai:2/{B}?key={KEY}&home={home}"),
            format!("caravanserai:1/{B}"),
            format!("caravanserai:1/nope?key={KEY}&home={home}"),
            ticket(&format!("home={home}")),
            ticket(&format!("key={KEY}")),
            ticket(&format!("key={KEY}&key={KEY}&home={home}")),
            ticket(&format!("key=ed25519:short&home={home}")),
            ticket(&format!("key={KEY}&home=http://a.example/boards/{B}")),
            ticket(&format!(
                "key={KEY}&home=https://a.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4F"
            )),
            ticket(&format!("key={KEY}&home=%zz")),
            ticket(&format!("key={KEY}&home=%FF")),
        ] {
            assert!(Ticket::parse(&bad).is_err(), "{bad}");
        }
    }

    use crate::json::{n, obj, s};
    use crate::receipt::b64url;
    use ed25519_dalek::{Signer as _, SigningKey};

    fn signing(seed: u8) -> (SigningKey, String) {
        let k = SigningKey::from_bytes(&[seed; 32]);
        let id = format!("ed25519:{}", b64url(&k.verifying_key().to_bytes()));
        (k, id)
    }

    fn record(k: &SigningKey, key: &str, board: &str, home: &str, since: i64) -> String {
        let body = obj([
            ("v", n(1)),
            ("board", s(board)),
            ("key", s(key)),
            ("home", s(home)),
            ("since", n(since)),
            ("issued_at", n(1_797_035_468_174)),
        ]);
        let mut msg = HOME_DOMAIN.to_vec();
        msg.extend_from_slice(canonical(&body).as_bytes());
        let sig = b64url(&k.sign(&msg).to_bytes());
        let Value::Object(mut m) = body else {
            unreachable!()
        };
        m.push(("sig".into(), Value::String(sig)));
        canonical(&Value::Object(m))
    }

    fn at(host: &str) -> String {
        format!("https://{host}/boards/{B}")
    }

    #[test]
    fn a_signed_record_verifies_and_each_tamper_fails() {
        let (k, key) = signing(7);
        let good = record(&k, &key, B, &at("a.example"), 3);
        let r = verify_home_record(&good, &key, B).unwrap();
        assert_eq!((r.home.as_str(), r.since), (at("a.example").as_str(), 3));

        let (other, other_key) = signing(8);
        assert_eq!(
            verify_home_record(&good, &other_key, B).unwrap_err(),
            "key is not the trusted board key"
        );
        let wrong_board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
        assert_eq!(
            verify_home_record(&good, &key, wrong_board).unwrap_err(),
            "board"
        );
        // A malformed board is refused even when the record carries it too.
        let bad_board = record(&k, &key, "not-a-board", &at("a.example"), 3);
        assert_eq!(
            verify_home_record(&bad_board, &key, "not-a-board").unwrap_err(),
            "board"
        );
        // Signed by another key but claiming the trusted one.
        let forged = record(&other, &key, B, &at("a.example"), 3);
        assert_eq!(verify_home_record(&forged, &key, B).unwrap_err(), "sig");
        // A changed member breaks the signature.
        let moved = good.replace("\"since\":3", "\"since\":4");
        assert_eq!(verify_home_record(&moved, &key, B).unwrap_err(), "sig");
        let extra = good.replacen('{', "{\"x\":1,", 1);
        assert_eq!(verify_home_record(&extra, &key, B).unwrap_err(), "members");
        let other_board_home = record(
            &k,
            &key,
            B,
            "https://a.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4F",
            3,
        );
        assert_eq!(
            verify_home_record(&other_board_home, &key, B).unwrap_err(),
            "home"
        );
    }

    #[test]
    fn the_highest_since_wins_and_a_tie_is_a_fork() {
        let (k, key) = signing(7);
        let first = record(&k, &key, B, &at("a.example"), 1);
        let second = record(&k, &key, B, &at("b.example"), 5);
        let rival = record(&k, &key, B, &at("c.example"), 5);
        let junk = "{}".to_owned();

        match choose_home([first.as_str(), second.as_str(), junk.as_str()], &key, B) {
            HomeChoice::Home(r) => assert_eq!(r.home, at("b.example")),
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            choose_home([second.as_str(), first.as_str(), rival.as_str()], &key, B),
            HomeChoice::Fork(..)
        ));
        // The same record twice is not a fork.
        assert!(matches!(
            choose_home([second.as_str(), second.as_str()], &key, B),
            HomeChoice::Home(_)
        ));
        assert_eq!(choose_home([junk.as_str()], &key, B), HomeChoice::None);
        // A later, higher record clears an earlier tie.
        let third = record(&k, &key, B, &at("d.example"), 9);
        match choose_home([second.as_str(), rival.as_str(), third.as_str()], &key, B) {
            HomeChoice::Home(r) => assert_eq!(r.home, at("d.example")),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn an_iroh_home_is_a_valid_ticket() {
        let t = Ticket::parse(&ticket(&format!("key={KEY}&home=iroh:{KEY}"))).unwrap();
        assert_eq!(t.home, format!("iroh:{KEY}"));
    }
}
