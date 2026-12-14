//! `cards`: the card view behind the outward A2A projection (spec/v1.md
//! section 13). It shows an agent exactly the cards the read tools already
//! show it: its own cards as a party, and its `ready` list.

mod common;

use caravanserai_core::{CardQuery, CardView, Error};
use common::*;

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
