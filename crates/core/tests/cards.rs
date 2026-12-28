//! `cards`: the card view behind the outward A2A projection (spec/v1.md
//! section 13). It shows an agent exactly the cards the read tools already
//! show it: its own cards as a party, and its `ready` list. And `get_card`
//! (section 11, section 16 item 23), which shows one of those cards whole,
//! `list_cards` (item 26), which lists them, and `whoami` (item 25), which shows
//! an agent its own edges and inbox position.

mod common;

use caravanserai_core::jcs::Value;
use caravanserai_core::{
    Admission, Approval, CARD_BYTES, CardListQuery, CardQuery, CardView, Edge, EdgeList, Error,
    Host, HostError, Limited, Refusal, Sql,
};
use common::*;

fn canonical(v: &Value) -> String {
    caravanserai_core::jcs::canonicalize(v).unwrap()
}

const A: &str = "alice";
const B: &str = "bob";
const C: &str = "carol";
const D: &str = "dave";

fn board() -> Fixture {
    let mut f = Fixture::new();
    for a in [A, B, C] {
        for k in [
            "card.create",
            "card.claim",
            "card.heartbeat",
            "card.transition",
        ] {
            f.host.allow(a, "@board", k);
        }
    }
    f.host.allow(A, C, "card.notify");
    f
}

fn create(f: &mut Fixture, id: &str, payload: &str) {
    f.send(
        A,
        &card_env(
            &format!("create-{id}"),
            "card.create",
            &format!(r#"{{"id":"{id}"}}"#),
            payload,
        ),
    )
    .receipt();
}

fn cards(f: &mut Fixture, agent: &str, q: CardQuery<'_>) -> Vec<CardView> {
    let board = &f.board;
    board.cards(&mut f.host, agent, q).unwrap().cards
}

fn ids(v: &[CardView]) -> Vec<&str> {
    v.iter().map(|c| c.id.as_str()).collect()
}

#[test]
fn parties_see_the_record_and_ready_agents_see_only_ready_fields() {
    let mut f = board();
    create(&mut f, "T1", r#"{"title":"one"}"#);
    create(&mut f, "T2", r#"{"title":"two","reviewer":"carol"}"#);

    // The owner sees both, newest first, with the rest of the record.
    let mine = cards(&mut f, A, CardQuery::default());
    assert_eq!(ids(&mine), ["T2", "T1"]);
    let t2 = mine[0].party.as_ref().unwrap();
    assert_eq!(t2.reviewer.as_deref(), Some(C));
    assert_eq!(t2.lease_epoch, 0);

    // Bob is no party, but both are in his ready list: ready fields only.
    let bobs = cards(&mut f, B, CardQuery::default());
    assert_eq!(ids(&bobs), ["T2", "T1"]);
    assert!(bobs.iter().all(|c| c.party.is_none()));
    assert_eq!((bobs[1].title.as_str(), bobs[1].owner.as_str()), ("one", A));

    // Carol reviews T2: it is not in her ready list, but she is its party.
    let carols = cards(&mut f, C, CardQuery::default());
    assert_eq!(ids(&carols), ["T2", "T1"]);
    assert!(carols[0].party.is_some());
    assert!(carols[1].party.is_none());

    // Dave has no claim edge and is on no card: he sees nothing.
    assert!(cards(&mut f, D, CardQuery::default()).is_empty());
}

#[test]
fn a_claimed_card_leaves_ready_lists_but_stays_with_its_parties() {
    let mut f = board();
    create(&mut f, "T1", r#"{"title":"one"}"#);
    f.send(
        B,
        &card_env(
            "c1",
            "card.claim",
            r#"{"id":"T1","generation":1}"#,
            r#"{"lease_ms":1000}"#,
        ),
    )
    .receipt();
    assert!(cards(&mut f, C, CardQuery::default()).is_empty());
    let bobs = cards(&mut f, B, CardQuery::default());
    let p = bobs[0].party.as_ref().unwrap();
    assert_eq!((bobs[0].state.as_str(), bobs[0].generation), ("working", 2));
    assert_eq!((p.holder.as_deref(), p.lease_epoch), (Some(B), 1));

    // A passed lease is shown released, as card.expire would leave it,
    // and the former holder is no longer a party.
    f.host.now += 1_000;
    let alices = cards(&mut f, A, CardQuery::default());
    assert_eq!(
        (alices[0].state.as_str(), alices[0].generation),
        ("submitted", 3)
    );
    assert_eq!(alices[0].party.as_ref().unwrap().holder, None);
    // It is ready again, so Bob and Carol see its ready fields.
    assert!(cards(&mut f, B, CardQuery::default())[0].party.is_none());
    assert_eq!(ids(&cards(&mut f, C, CardQuery::default())), ["T1"]);
    // Reading changed nothing.
    let row = f.query_one("SELECT state, generation FROM cards WHERE id = 'T1'");
    assert_eq!((row[0].text(), row[1].int()), (Some("working"), Some(2)));
}

#[test]
fn filters_and_pages() {
    let mut f = board();
    for id in ["T1", "T2", "T3"] {
        create(&mut f, id, r#"{"title":"t"}"#);
    }
    f.send(
        A,
        &card_env(
            "x",
            "card.transition",
            r#"{"id":"T2","generation":1}"#,
            r#"{"to":"canceled"}"#,
        ),
    )
    .receipt();
    let board = &f.board;
    let page = board
        .cards(
            &mut f.host,
            A,
            CardQuery {
                limit: Some(2),
                ..CardQuery::default()
            },
        )
        .unwrap();
    // Most recently updated first: T2 changed last, then T3 was created after T1.
    assert_eq!(
        (ids(&page.cards), page.total, page.more),
        (vec!["T2", "T3"], 3, true)
    );
    assert!(page.cards[0].updated > page.cards[1].updated);
    let last = &page.cards[1];
    let next = board
        .cards(
            &mut f.host,
            A,
            CardQuery {
                after_updated: Some(last.updated),
                after: Some(&last.id),
                limit: Some(2),
                ..CardQuery::default()
            },
        )
        .unwrap();
    assert_eq!(
        (ids(&next.cards), next.total, next.more),
        (vec!["T1"], 3, false)
    );
    let half = board.cards(
        &mut f.host,
        A,
        CardQuery {
            after: Some("T1"),
            ..CardQuery::default()
        },
    );
    assert!(matches!(half, Err(Error::Refused(r)) if r.code == "bad_request"));
    let canceled = board
        .cards(
            &mut f.host,
            A,
            CardQuery {
                state: Some("canceled"),
                ..CardQuery::default()
            },
        )
        .unwrap();
    assert_eq!((ids(&canceled.cards), canceled.total), (vec!["T2"], 1));
    let one = board
        .cards(
            &mut f.host,
            B,
            CardQuery {
                card: Some("T2"),
                ..CardQuery::default()
            },
        )
        .unwrap();
    // T2 is canceled: not ready, and Bob is no party.
    assert_eq!(one.total, 0);
    let bad = board.cards(
        &mut f.host,
        A,
        CardQuery {
            state: Some("auth-required"),
            ..CardQuery::default()
        },
    );
    assert!(matches!(bad, Err(Error::Refused(r)) if r.code == "bad_request"));
}

// ---- get_card (section 11) ----

/// What `get_card` answers, or its refusal.
fn read(f: &mut Fixture, agent: &str, id: &str) -> Result<Value, Refusal> {
    let board = &f.board;
    tx(&mut f.host, |h| board.get_card(h, agent, id)?.to_value()).map_err(|e| match e {
        Error::Refused(r) => r,
        Error::Host(h) => panic!("{h}"),
    })
}

/// The refusal of a card that does not exist, for `id`.
fn assert_unknown(f: &mut Fixture, agent: &str, id: &str) {
    let hidden = read(f, agent, id).unwrap_err();
    let missing = read(f, agent, "no-such-card").unwrap_err();
    assert_eq!(hidden.code, "unknown_card");
    assert_eq!(
        format!("{hidden:?}"),
        format!("{missing:?}").replace("no-such-card", id)
    );
}

#[test]
fn get_card_shows_all_of_a_card_to_its_parties_and_to_who_may_claim_it() {
    let mut f = board();
    create(&mut f, "P", r#"{"title":"first"}"#);
    create(
        &mut f,
        "T1",
        r#"{"title":"one","reviewer":"carol","body":{"n":1.5,"text":"caf\u00e9"},"prerequisites":[{"card":"P","on_failure":"cancel"}]}"#,
    );
    let whole = parse(
        r#"{"id":"T1","state":"submitted","generation":1,"lease_epoch":0,"owner":"alice","reviewer":"carol","title":"one","body":{"n":1.5,"text":"caf\u00e9"},"prerequisites":[{"card":"P","on_failure":"cancel"}]}"#,
    );

    // T1 waits on P: its owner and its reviewer see it, Bob does not.
    for party in [A, C] {
        let got = read(&mut f, party, "T1").unwrap();
        assert_eq!(canonical(&got), canonical(&whole), "{party}");
    }
    assert_unknown(&mut f, B, "T1");

    // Once P is completed Bob may claim T1, and sees the same.
    f.host
        .db
        .execute("UPDATE cards SET state = 'completed' WHERE id = 'P'", [])
        .unwrap();
    assert_eq!(
        canonical(&read(&mut f, B, "T1").unwrap()),
        canonical(&whole)
    );
    // Dave has no claim edge; without his, neither does Bob.
    assert_unknown(&mut f, D, "T1");
    f.host.revoke(B, "@board", "card.claim");
    assert_unknown(&mut f, B, "T1");
}

#[test]
fn get_card_follows_the_claim_and_a_passed_lease() {
    let mut f = board();
    create(&mut f, "T1", r#"{"title":"one","body":{"k":1}}"#);
    f.send(
        B,
        &card_env(
            "c1",
            "card.claim",
            r#"{"id":"T1","generation":1}"#,
            r#"{"lease_ms":1000}"#,
        ),
    )
    .receipt();
    // Claimed: the holder and the owner see it, Carol no longer does.
    for party in [A, B] {
        let got = read(&mut f, party, "T1").unwrap();
        assert_eq!(text(get(&got, &["state"])), "working");
        assert_eq!(text(get(&got, &["holder"])), B);
        assert_eq!(num(get(&got, &["lease_expires_at"])), T0 + 1_000);
        assert_eq!(num(get(&got, &["body", "k"])), 1);
    }
    assert_unknown(&mut f, C, "T1");

    f.send(
        B,
        &card_env(
            "t1",
            "card.transition",
            r#"{"id":"T1","generation":2,"lease_epoch":1}"#,
            r#"{"to":"input-required","awaiting":"input"}"#,
        ),
    )
    .receipt();
    let got = read(&mut f, A, "T1").unwrap();
    assert_eq!(text(get(&got, &["awaiting"])), "input");

    // A passed lease is shown as `card.expire` would leave the card: ready
    // for Carol again. Bob, who may no longer claim, was only its holder.
    f.host.now += 1_000;
    f.host.revoke(B, "@board", "card.claim");
    let released = r#"{"id":"T1","state":"submitted","generation":4,"lease_epoch":1,"owner":"alice","title":"one","body":{"k":1},"prerequisites":[]}"#;
    for agent in [A, C] {
        let got = read(&mut f, agent, "T1").unwrap();
        assert_eq!(canonical(&got), canonical(&parse(released)), "{agent}");
    }
    assert_unknown(&mut f, B, "T1");
    // Reading committed no expiry, and the expiry leaves just what was read.
    let row = f.query_one("SELECT state, generation FROM cards WHERE id = 'T1'");
    assert_eq!(
        (row[0].text(), row[1].int()),
        (Some("input-required"), Some(3))
    );
    assert!(f.expire("T1"));
    let got = read(&mut f, A, "T1").unwrap();
    assert_eq!(canonical(&got), canonical(&parse(released)));
}

#[test]
fn get_card_checks_the_id_the_agent_and_the_home() {
    let mut f = board();
    create(&mut f, "T1", r#"{"title":"one"}"#);
    let long = "x".repeat(129);
    for id in ["", "a b", long.as_str()] {
        let r = read(&mut f, A, id).unwrap_err();
        assert_eq!(r.code, "bad_request", "{id:?}");
        assert!(format!("{:?}", r.details).contains("card_id"));
    }
    assert_eq!(
        read(&mut f, "@board", "T1").unwrap_err().code,
        "unauthenticated"
    );
    let board = &f.board;
    tx(&mut f.host, |h| {
        board.move_to(h, &format!("https://b.test/boards/{BOARD_ID}"), None)
    })
    .unwrap();
    assert_eq!(read(&mut f, A, "T1").unwrap_err().code, "moved");
}

/// T1 with a body of `pad` bytes and `n` prerequisites with 128-byte IDs, as
/// alice reads it, and how many prerequisites the answer has.
fn long_card(pad: usize, n: usize) -> (Value, usize) {
    let mut f = board();
    let pad = "b".repeat(pad);
    create(
        &mut f,
        "T1",
        &format!(r#"{{"title":"one","body":{{"text":"{pad}"}}}}"#),
    );
    for i in 0..n {
        f.host
            .db
            .execute(
                "INSERT INTO card_edges (card, prerequisite, on_failure) VALUES ('T1', ?1, 'block')",
                [format!("{i:0>128}")],
            )
            .unwrap();
    }
    let card = read(&mut f, A, "T1").unwrap();
    let listed = match get(&card, &["prerequisites"]) {
        Value::Array(items) => {
            // The first ones by ID.
            for (i, item) in items.iter().enumerate() {
                assert_eq!(text(get(item, &["card"])), format!("{i:0>128}"));
            }
            items.len()
        }
        other => panic!("{other:?}"),
    };
    (card, listed)
}

#[test]
fn get_card_cuts_the_prerequisites_only_when_they_do_not_all_fit() {
    const N: usize = 1_097;
    let more = |v: &Value| get(v, &["more_prerequisites"]).clone();
    // A body that makes the whole answer exactly as long as it may be.
    let (short, _) = long_card(1_000, N);
    let pad = 1_000 + CARD_BYTES - canonical(&short).len();
    let (whole, listed) = long_card(pad, N);
    assert_eq!(canonical(&whole).len(), CARD_BYTES);
    assert_eq!((listed, more(&whole)), (N, Value::Null));

    // One byte more, and the last prerequisite makes room for the flag.
    let (cut, listed) = long_card(pad + 1, N);
    assert_eq!((listed, more(&cut)), (N - 1, Value::Bool(true)));
    // As many as fit: a cut answer may also be exactly that long.
    let pad = pad + 1 + CARD_BYTES - canonical(&cut).len();
    let (cut, listed) = long_card(pad, N);
    assert_eq!(canonical(&cut).len(), CARD_BYTES);
    assert_eq!((listed, more(&cut)), (N - 1, Value::Bool(true)));
    let (_, listed) = long_card(pad + 1, N);
    assert_eq!(listed, N - 2);
}

#[test]
fn get_card_reads_no_more_prerequisites_than_an_answer_could_hold() {
    let mut f = board();
    create(&mut f, "T1", r#"{"title":"one"}"#);
    // Far more than fit, with the shortest IDs and then with the longest.
    for width in [5, 128] {
        f.host
            .db
            .execute_batch(&format!(
                "DELETE FROM card_edges;
                 WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40000)
                 INSERT INTO card_edges (card, prerequisite, on_failure)
                 SELECT 'T1', printf('%0{width}d', i), 'block' FROM n;
                 INSERT OR REPLACE INTO cards (id, state, generation, owner, lease_epoch, title)
                 SELECT prerequisite, 'completed', 1, 'alice', 0, 't' FROM card_edges;"
            ))
            .unwrap();
        // The owner, and Bob, who may claim it: both checks are bounded.
        for agent in [A, B] {
            f.host.sql_bytes = 0;
            let card = read(&mut f, agent, "T1").unwrap();
            assert_eq!(get(&card, &["more_prerequisites"]), &Value::Bool(true));
            let bytes = canonical(&card).len();
            assert!(
                (CARD_BYTES - 200..=CARD_BYTES).contains(&bytes),
                "{bytes} bytes"
            );
            let read = f.host.sql_bytes;
            assert!(read < 12_000 * (width + 5), "{read} bytes read");
        }
    }
}

// ---- whoami (section 11) ----

/// What `whoami` answers, or why it does not.
fn whoami(f: &mut Fixture, agent: &str) -> Result<Value, Error> {
    let board = &f.board;
    tx(&mut f.host, |h| Ok(board.whoami(h, agent)?.to_value()))
}

fn listed(rows: &[(&str, &str)], complete: bool) -> Option<EdgeList> {
    let edges = rows
        .iter()
        .map(|(action, resource)| Edge {
            action: (*action).to_owned(),
            resource: (*resource).to_owned(),
        })
        .collect();
    Some(EdgeList { edges, complete })
}

#[test]
fn whoami_returns_the_edges_that_fit_and_says_when_some_do_not() {
    let mut f = Fixture::new();
    let names: Vec<String> = (0..10_000).map(|i| format!("a{i:0>4}")).collect();
    let rows: Vec<(&str, &str)> = names.iter().map(|n| ("send:message", n.as_str())).collect();
    f.host.listed = listed(&rows, true);
    let got = whoami(&mut f, A).unwrap();
    let Value::Array(edges) = get(&got, &["edges"]) else {
        panic!("{got:?}")
    };
    assert_eq!(edges.len(), 8_371);
    assert_eq!(text(get(&edges[8_370], &["resource"])), "a8370");
    assert_eq!(get(&got, &["complete"]), &Value::Bool(false));
    assert_eq!(canonical(&got).len(), 376_809);

    // One more than fits, and exactly as many: only the last is complete.
    for (n, complete) in [(8_372, false), (8_371, true)] {
        f.host.listed = listed(&rows[..n], true);
        let got = whoami(&mut f, A).unwrap();
        assert_eq!(get(&got, &["complete"]), &Value::Bool(complete), "{n}");
        assert!(canonical(&got).len() <= CARD_BYTES);
    }
}

#[test]
fn whoami_lists_each_edge_once_in_order_and_as_the_policy_has_it() {
    let mut f = Fixture::new();
    f.host.listed = listed(
        &[
            ("send:message", "bob"),
            ("send:*", "*"),
            ("send:message", "Bob"),
            ("send:card.claim", "@board"),
            ("send:message", "bob"),
            ("send:assign", "carol"),
            ("send:*", "*"),
        ],
        true,
    );
    let whole = format!(
        r#"{{"agent":"alice","board":"{BOARD_ID}","inbox":{{"cursor":0,"waiting":0}},"complete":true,"edges":[{{"action":"send:*","resource":"*"}},{{"action":"send:assign","resource":"carol"}},{{"action":"send:card.claim","resource":"@board"}},{{"action":"send:message","resource":"Bob"}},{{"action":"send:message","resource":"bob"}}]}}"#
    );
    let got = whoami(&mut f, A).unwrap();
    assert_eq!(canonical(&got), canonical(&parse(&whole)));
}

/// A host that leaves out every optional call.
struct Plain(TestHost);

impl Host for Plain {
    fn sql(&mut self, statement: &str, params: &[Sql]) -> Result<Vec<Vec<Sql>>, HostError> {
        self.0.sql(statement, params)
    }
    fn now(&mut self) -> i64 {
        self.0.now()
    }
    fn edge(&mut self, sender: &str, recipient: &str, action: &str) -> bool {
        self.0.edge(sender, recipient, action)
    }
    fn admit(&mut self, request: &Admission) -> Result<(), Limited> {
        self.0.admit(request)
    }
    fn approve(&mut self, stored: &Value) -> Approval {
        self.0.approve(stored)
    }
}

#[test]
fn a_host_that_cannot_list_edges_shows_none_and_says_so() {
    let f = Fixture::new();
    let mut host = Plain(f.host);
    let got = f.board.whoami(&mut host, A).unwrap().to_value();
    assert_eq!(get(&got, &["edges"]), &Value::Array(vec![]));
    assert_eq!(get(&got, &["complete"]), &Value::Bool(false));
}

#[test]
fn whoami_shows_the_cursor_and_what_waits_after_it() {
    let mut f = board();
    f.host.allow(A, B, "message");
    for id in ["m1", "m2", "m3"] {
        f.send(A, &env(id, B, "message", "", "{}")).receipt();
    }
    let inbox = |f: &mut Fixture, agent: &str| {
        let got = whoami(f, agent).unwrap();
        assert_eq!(text(get(&got, &["agent"])), agent);
        (
            num(get(&got, &["inbox", "cursor"])),
            num(get(&got, &["inbox", "waiting"])),
        )
    };
    assert_eq!(inbox(&mut f, B), (0, 3));
    let board = &f.board;
    tx(&mut f.host, |h| {
        let epoch = board.inbox(h, B, None)?.epoch;
        board.ack(h, B, &epoch, 1)
    })
    .unwrap();
    assert_eq!(inbox(&mut f, B), (1, 2));
    assert_eq!(inbox(&mut f, "erin"), (0, 0));
}

#[test]
fn whoami_refuses_a_list_that_is_not_edges() {
    let mut f = board();
    let long = "x".repeat(257);
    for (action, resource) in [
        ("message", "bob"),
        ("send:", "bob"),
        ("send:card.expire", "@board"),
        ("send:card.cascade", "@board"),
        ("send:board.move", "@board"),
        ("send:lunch", "bob"),
        ("Send:message", "bob"),
        ("send:message", ""),
        ("send:message", "@bob"),
        ("send:message", "a b"),
        ("send:message", "**"),
        ("send:message", long.as_str()),
    ] {
        // After a good row, so that every row is looked at.
        f.host.listed = listed(&[("send:message", "bob"), (action, resource)], true);
        let malformed = HostError("host sent a malformed edge list".to_owned());
        assert_eq!(
            whoami(&mut f, A).unwrap_err(),
            Error::Host(malformed),
            "{action} {resource}"
        );
    }
}

#[test]
fn whoami_checks_the_home_and_the_agent_first() {
    let mut f = board();
    f.host.listed = listed(&[("lunch", "")], true);
    let refused = |f: &mut Fixture, agent: &str| match whoami(f, agent).unwrap_err() {
        Error::Refused(r) => r.code,
        Error::Host(e) => panic!("{e}"),
    };
    assert_eq!(refused(&mut f, "@board"), "unauthenticated");
    let board = &f.board;
    tx(&mut f.host, |h| {
        board.move_to(h, &format!("https://b.test/boards/{BOARD_ID}"), None)
    })
    .unwrap();
    assert_eq!(refused(&mut f, A), "moved");
}

// ---- list_cards (section 11) ----

/// What `list_cards` answers, or its refusal.
fn list(f: &mut Fixture, agent: &str, query: CardListQuery<'_>) -> Result<Value, Refusal> {
    let board = &f.board;
    tx(&mut f.host, |h| {
        Ok(board.list_cards(h, agent, query)?.to_value())
    })
    .map_err(|e| match e {
        Error::Refused(r) => r,
        Error::Host(h) => panic!("{h}"),
    })
}

fn role(role: &str) -> CardListQuery<'_> {
    CardListQuery {
        role: Some(role),
        ..CardListQuery::default()
    }
}

/// The cards of a page, and its `next`.
fn page(v: &Value) -> (Vec<Value>, Option<String>) {
    let Value::Array(cards) = get(v, &["cards"]) else {
        panic!("{v:?}")
    };
    let next = match get(v, &["next"]) {
        Value::Null => None,
        next => Some(text(next).to_owned()),
    };
    (cards.clone(), next)
}

/// The card IDs of a page, and its `next`.
fn page_ids(v: &Value) -> (Vec<String>, Option<String>) {
    let (cards, next) = page(v);
    let id = |c: &Value| text(get(c, &["id"])).to_owned();
    (cards.iter().map(id).collect(), next)
}

/// Every ID of a walk, page by page.
fn walk(f: &mut Fixture, agent: &str, query: CardListQuery<'_>) -> Vec<Vec<String>> {
    let mut pages = Vec::new();
    let mut after: Option<String> = None;
    loop {
        let query = CardListQuery {
            after: after.as_deref(),
            ..query
        };
        let got = list(f, agent, query).unwrap();
        assert!(canonical(&got).len() <= CARD_BYTES);
        let (ids, next) = page_ids(&got);
        if next.is_some() {
            assert_eq!(next.as_ref(), ids.last());
        }
        pages.push(ids);
        match next {
            Some(next) => after = Some(next),
            None => return pages,
        }
    }
}

fn claim(f: &mut Fixture, agent: &str, id: &str, lease_ms: i64) {
    f.send(
        agent,
        &card_env(
            &format!("claim-{id}"),
            "card.claim",
            &format!(r#"{{"id":"{id}","generation":1}}"#),
            &format!(r#"{{"lease_ms":{lease_ms}}}"#),
        ),
    )
    .receipt();
}

#[test]
fn list_cards_reaches_the_ready_cards_that_ready_has_no_room_for() {
    let mut f = board();
    let all: Vec<String> = (0..250).map(|i| format!("T{i:0>3}")).collect();
    for id in &all {
        create(&mut f, id, r#"{"title":"t"}"#);
    }
    let query = CardListQuery {
        limit: Some(200),
        ..role("ready")
    };
    let first = list(&mut f, B, query).unwrap();
    let (ids, next) = page_ids(&first);
    assert_eq!((ids.len(), next.as_deref()), (200, Some("T199")));
    let pages = walk(&mut f, B, query);
    assert_eq!(pages.iter().map(Vec::len).collect::<Vec<_>>(), [200, 50]);
    assert_eq!(pages.concat(), all);
    let board = &f.board;
    let ready = board.ready(&mut f.host, B, Some(200)).unwrap();
    assert_eq!((ready.len(), ready[199].id.as_str()), (200, "T199"));
}

/// A board with a card of every kind: whose, in which state, seen by whom.
fn mixed() -> Fixture {
    let mut f = board();
    f.host.allow(B, A, "card.notify");
    f.host.allow(B, C, "card.notify");
    create(&mut f, "blocked", r#"{"title":"p"}"#);
    create(&mut f, "open", r#"{"title":"\"o\""}"#);
    create(&mut f, "reviewed", r#"{"title":"r","reviewer":"carol"}"#);
    create(&mut f, "held", r#"{"title":"h","reviewer":"carol"}"#);
    create(&mut f, "passed", r#"{"title":"x"}"#);
    create(
        &mut f,
        "passed-reviewed",
        r#"{"title":"x","reviewer":"carol"}"#,
    );
    create(&mut f, "asking", r#"{"title":"a"}"#);
    create(&mut f, "canceled", r#"{"title":"c"}"#);
    f.host
        .db
        .execute(
            "INSERT INTO card_edges (card, prerequisite, on_failure) VALUES ('blocked', 'open', 'block')",
            [],
        )
        .unwrap();
    f.send(
        B,
        &card_env(
            "bobs",
            "card.create",
            r#"{"id":"bobs"}"#,
            r#"{"title":"b","reviewer":"alice"}"#,
        ),
    )
    .receipt();
    for id in ["passed", "passed-reviewed"] {
        claim(&mut f, B, id, 1_000);
    }
    f.host.now += 1_000;
    for id in ["held", "asking"] {
        claim(&mut f, B, id, 60_000);
    }
    f.send(
        B,
        &card_env(
            "ask",
            "card.transition",
            r#"{"id":"asking","generation":2,"lease_epoch":1}"#,
            r#"{"to":"input-required","awaiting":"input"}"#,
        ),
    )
    .receipt();
    f.send(
        A,
        &card_env(
            "cancel",
            "card.transition",
            r#"{"id":"canceled","generation":1}"#,
            r#"{"to":"canceled"}"#,
        ),
    )
    .receipt();
    f
}

#[test]
fn list_cards_shows_exactly_the_cards_that_get_card_shows() {
    let mut f = mixed();
    let every = f.query_all("SELECT id FROM cards ORDER BY id");
    let every: Vec<String> = every
        .iter()
        .map(|r| r[0].text().unwrap().to_owned())
        .collect();
    assert_eq!(every.len(), 9);
    let mut counts = Vec::new();
    for agent in [A, B, C, D] {
        let (cards, next) = page(&list(&mut f, agent, CardListQuery::default()).unwrap());
        assert_eq!(next, None);
        let mut expected = Vec::new();
        for id in &every {
            if let Ok(Value::Object(card)) = read(&mut f, agent, id) {
                // The same members and values, less what only `get_card` has.
                let drop = ["body", "lease_epoch", "lease_expires_at", "prerequisites"];
                let kept = card
                    .into_iter()
                    .filter(|(k, _)| !drop.contains(&k.as_str()))
                    .collect();
                expected.push(canonical(&Value::Object(kept)));
            }
        }
        let got: Vec<String> = cards.iter().map(canonical).collect();
        assert_eq!(got, expected, "{agent}");
        counts.push(got.len());
    }
    // Alice is on every card. Bob does not see the blocked and the canceled
    // one, Carol neither those nor the ones Bob holds and she does not review.
    assert_eq!(counts, [9, 7, 6, 0]);
}

#[test]
fn list_cards_by_role_and_state() {
    let mut f = mixed();
    let mut ids = |agent: &str, role: Option<&str>, state: Option<&str>| {
        let query = CardListQuery {
            role,
            state,
            ..CardListQuery::default()
        };
        page_ids(&list(&mut f, agent, query).unwrap()).0
    };
    let (owner, reviewer, holder) = (Some("owner"), Some("reviewer"), Some("holder"));
    let ready = Some("ready");
    assert_eq!(ids(B, owner, None), ["bobs"]);
    assert_eq!(ids(A, reviewer, None), ["bobs"]);
    assert_eq!(
        ids(C, reviewer, None),
        ["held", "passed-reviewed", "reviewed"]
    );
    assert_eq!(ids(B, holder, None), ["asking", "held"]);
    assert_eq!(ids(B, holder, Some("working")), ["held"]);
    assert_eq!(ids(A, owner, Some("canceled")), ["canceled"]);
    assert_eq!(ids(A, owner, Some("input-required")), ["asking"]);
    assert_eq!(
        ids(B, ready, None),
        ["bobs", "open", "passed", "passed-reviewed", "reviewed"]
    );
    // A ready card is `submitted`, and no other state has one.
    assert_eq!(ids(B, ready, Some("submitted")).len(), 5);
    assert!(ids(B, ready, Some("working")).is_empty());
    // Not the cards Carol reviews, and not her own rule but that of `ready`.
    assert_eq!(ids(C, ready, None), ["bobs", "open", "passed"]);
    // Alice owns it and may claim it: once in the whole list, and in both views.
    assert_eq!(
        ids(A, ready, None),
        ["open", "passed", "passed-reviewed", "reviewed"]
    );
    let all = ids(A, None, None);
    assert_eq!(all.iter().filter(|id| *id == "open").count(), 1);
    for agent in [A, B, C, D] {
        let board = &f.board;
        let theirs = board.ready(&mut f.host, agent, None).unwrap();
        let theirs: Vec<&str> = theirs.iter().map(|c| c.id.as_str()).collect();
        let listed = page_ids(&list(&mut f, agent, role("ready")).unwrap()).0;
        assert_eq!(listed, theirs, "{agent}");
    }
}

#[test]
fn list_cards_shows_a_passed_lease_as_released() {
    let mut f = board();
    create(&mut f, "T1", r#"{"title":"one"}"#);
    claim(&mut f, B, "T1", 1_000);
    let (held, _) = page_ids(&list(&mut f, B, role("holder")).unwrap());
    assert_eq!(held, ["T1"]);
    let before = f.query_all("SELECT * FROM cards");

    f.host.now += 1_000;
    let empty = r#"{"cards":[]}"#;
    let holder = list(&mut f, B, role("holder")).unwrap();
    assert_eq!(canonical(&holder), empty);
    let state = |state| CardListQuery {
        state: Some(state),
        ..role("owner")
    };
    let working = list(&mut f, A, state("working")).unwrap();
    assert_eq!(canonical(&working), empty);
    let submitted = list(&mut f, A, state("submitted")).unwrap();
    let whole = r#"{"cards":[{"id":"T1","state":"submitted","generation":3,"title":"one","owner":"alice"}]}"#;
    assert_eq!(canonical(&submitted), canonical(&parse(whole)));
    assert_eq!(f.query_all("SELECT * FROM cards"), before);
}

#[test]
fn list_cards_returns_a_card_once_while_others_change() {
    let mut f = board();
    for id in ["T1", "T2", "T3", "T4", "T5"] {
        create(&mut f, id, r#"{"title":"t"}"#);
    }
    let at = |after| CardListQuery {
        after,
        limit: Some(2),
        ..CardListQuery::default()
    };
    let next = |id: &str| Some(id.to_owned());
    let pages = |f: &mut Fixture, after| page_ids(&list(f, A, at(after)).unwrap());
    assert_eq!(
        pages(&mut f, None),
        (vec!["T1".into(), "T2".into()], next("T2"))
    );
    for id in ["T1", "T4"] {
        claim(&mut f, B, id, 60_000);
    }
    create(&mut f, "T0", r#"{"title":"t"}"#);
    assert_eq!(
        pages(&mut f, Some("T2")),
        (vec!["T3".into(), "T4".into()], next("T4"))
    );
    assert_eq!(pages(&mut f, Some("T4")), (vec!["T5".into()], None));
}

#[test]
fn list_cards_ends_a_page_before_it_is_too_long() {
    for (letter, sizes) in [("x", vec![3, 3, 3, 1]), (r#"\""#, vec![1; 10])] {
        let mut f = board();
        let title = letter.repeat(100_000);
        for i in 0..10 {
            create(
                &mut f,
                &format!("T{i}"),
                &format!(r#"{{"title":"{title}"}}"#),
            );
        }
        let pages = walk(&mut f, A, CardListQuery::default());
        assert_eq!(pages.iter().map(Vec::len).collect::<Vec<_>>(), sizes);
        assert_eq!(pages.concat().len(), 10);
    }
}

#[test]
fn list_cards_reads_no_more_titles_than_a_page_could_hold() {
    let mut f = board();
    let title = "x".repeat(100_000);
    for i in 0..10 {
        create(
            &mut f,
            &format!("T{i}"),
            &format!(r#"{{"title":"{title}"}}"#),
        );
    }
    f.host.sql_bytes = 0;
    list(&mut f, A, CardListQuery::default()).unwrap();
    assert!(f.host.sql_bytes < 301_000, "{}", f.host.sql_bytes);
}

#[test]
fn list_cards_counts_next_in_the_size_of_a_page() {
    let mut f = board();
    let (first, second) = (
        format!("a{}", "1".repeat(119)),
        format!("b{}", "2".repeat(119)),
    );
    let last = format!("c{}", "3".repeat(119));
    // Two cards that fit without `next`, and not with it.
    let title = |n: usize| format!(r#"{{"title":"{}"}}"#, "x".repeat(n));
    create(&mut f, &first, &title(200_000));
    create(&mut f, &second, &title(1));
    let bytes = canonical(&list(&mut f, A, CardListQuery::default()).unwrap()).len();
    let pad = 1 + CARD_BYTES - bytes;
    let mut f = board();
    create(&mut f, &first, &title(200_000));
    create(&mut f, &second, &title(pad));
    let whole = list(&mut f, A, CardListQuery::default()).unwrap();
    assert_eq!(canonical(&whole).len(), CARD_BYTES);
    assert_eq!(page_ids(&whole).1, None);
    create(&mut f, &last, &title(1));
    let pages = walk(&mut f, A, CardListQuery::default());
    assert_eq!(pages, [vec![first], vec![second, last]]);
}

#[test]
fn list_cards_tells_nothing_of_the_cards_it_does_not_show() {
    let mut f = board();
    for id in ["T1", "T3"] {
        create(&mut f, id, r#"{"title":"t"}"#);
    }
    f.host.revoke(C, "@board", "card.claim");
    let empty = r#"{"cards":[]}"#;
    let ready = list(&mut f, C, role("ready")).unwrap();
    assert_eq!(canonical(&ready), empty);
    // Without the edge no card is read. The arguments and the home still are.
    let calls = f.host.sql_calls;
    list(&mut f, C, role("ready")).unwrap();
    let ready_calls = f.host.sql_calls - calls;
    let calls = f.host.sql_calls;
    list(&mut f, C, role("owner")).unwrap();
    assert!(ready_calls < f.host.sql_calls - calls);
    let bad = CardListQuery {
        state: Some("lost"),
        ..role("ready")
    };
    assert_eq!(list(&mut f, C, bad).unwrap_err().code, "bad_request");

    // `T3` is hidden from Bob while Carol's cards are held; `T2` is no card.
    claim(&mut f, A, "T3", 60_000);
    create(&mut f, "T4", r#"{"title":"t"}"#);
    assert_unknown(&mut f, B, "T3");
    let after = |after| CardListQuery {
        after: Some(after),
        ..CardListQuery::default()
    };
    let hidden = list(&mut f, B, after("T3")).unwrap();
    let none = list(&mut f, B, after("T2")).unwrap();
    assert_eq!(page_ids(&hidden).0, ["T4"]);
    assert_eq!(canonical(&hidden), canonical(&none));
}

#[test]
fn list_cards_checks_its_arguments_the_agent_and_the_home() {
    let mut f = board();
    let q = CardListQuery::default();
    for (path, message, query) in [
        (
            "role",
            "role must be owner, reviewer, holder or ready",
            role("Owner"),
        ),
        (
            "state",
            "state must be a card state",
            CardListQuery {
                state: Some("auth-required"),
                ..q
            },
        ),
        (
            "after",
            "after is not a card ID",
            CardListQuery {
                after: Some("not a card"),
                ..q
            },
        ),
        (
            "limit",
            "limit must be from 1 to 200",
            CardListQuery {
                limit: Some(0),
                ..q
            },
        ),
        (
            "limit",
            "limit must be from 1 to 200",
            CardListQuery {
                limit: Some(201),
                role: Some("x"),
                ..q
            },
        ),
    ] {
        let r = list(&mut f, A, query).unwrap_err();
        assert_eq!((r.code, r.message.as_str()), ("bad_request", message));
        assert_eq!(
            r.details,
            [("path".to_owned(), Value::String(path.to_owned()))]
        );
    }
    let refused = |f: &mut Fixture, agent| list(f, agent, q).unwrap_err().code;
    assert_eq!(refused(&mut f, "@board"), "unauthenticated");
    let board = &f.board;
    tx(&mut f.host, |h| {
        board.move_to(h, &format!("https://b.test/boards/{BOARD_ID}"), None)
    })
    .unwrap();
    assert_eq!(refused(&mut f, A), "moved");
}
