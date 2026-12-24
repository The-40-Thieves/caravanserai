mod common;

use caravanserai_core::{Ticket, verify_home_record};
use caravanserai_daemon::BoxFut;
use caravanserai_daemon::home::{HomeFetcher, Refresh, current_home, refresh_home};
use caravanserai_daemon::store::Store;
use common::{B, FakeFetcher, board_key, home_record};

fn at(host: &str) -> String {
    format!("https://{host}/boards/{B}")
}

fn ticket(key: &str, host: &str) -> Ticket {
    Ticket {
        board: B.into(),
        key: key.into(),
        home: at(host),
    }
}

#[tokio::test]
async fn the_highest_since_wins_and_is_stored() {
    let (k, key) = board_key(7);
    let t = ticket(&key, "a.example");
    let store = Store::open_in_memory().unwrap();
    let fetcher = FakeFetcher::default();
    assert_eq!(current_home(&store, &t).unwrap(), at("a.example"));

    // The ticket's home has moved the board to b.
    fetcher.serve(
        &at("a.example"),
        Ok(home_record(&k, &key, &at("b.example"), 5)),
    );
    assert_eq!(
        refresh_home(&store, &fetcher, &t).await.unwrap(),
        Refresh::Changed {
            from: at("a.example"),
            to: at("b.example")
        }
    );
    assert_eq!(current_home(&store, &t).unwrap(), at("b.example"));
    assert_eq!(store.learned_home(B).unwrap().unwrap().since, 5);

    // b serves an older record (a stale cache, say): the stored one stays.
    fetcher.serve(
        &at("b.example"),
        Ok(home_record(&k, &key, &at("a.example"), 1)),
    );
    assert_eq!(
        refresh_home(&store, &fetcher, &t).await.unwrap(),
        Refresh::Same(at("b.example"))
    );
    assert_eq!(fetcher.fetched(), [at("a.example"), at("b.example")]);

    // b moves it on to c.
    fetcher.serve(
        &at("b.example"),
        Ok(home_record(&k, &key, &at("c.example"), 9)),
    );
    assert!(matches!(
        refresh_home(&store, &fetcher, &t).await.unwrap(),
        Refresh::Changed { to, .. } if to == at("c.example")
    ));
    assert_eq!(store.learned_home(B).unwrap().unwrap().since, 9);
}

#[tokio::test]
async fn a_fork_is_reported_and_the_learned_home_is_kept() {
    let (k, key) = board_key(7);
    let t = ticket(&key, "a.example");
    let store = Store::open_in_memory().unwrap();
    let fetcher = FakeFetcher::default();
    fetcher.serve(
        &at("a.example"),
        Ok(home_record(&k, &key, &at("b.example"), 5)),
    );
    refresh_home(&store, &fetcher, &t).await.unwrap();

    // b serves a record with the same since naming another home.
    fetcher.serve(
        &at("b.example"),
        Ok(home_record(&k, &key, &at("c.example"), 5)),
    );
    match refresh_home(&store, &fetcher, &t).await.unwrap() {
        Refresh::Fork { a, b } => {
            let mut homes = [a, b];
            homes.sort();
            assert_eq!(homes, [at("b.example"), at("c.example")]);
        }
        other => panic!("{other:?}"),
    }
    // The learned home is not replaced by either side.
    assert_eq!(current_home(&store, &t).unwrap(), at("b.example"));
}

#[tokio::test]
async fn forged_and_unreachable_records_change_nothing() {
    let (_, key) = board_key(7);
    let (other, _) = board_key(8);
    let t = ticket(&key, "a.example");
    let store = Store::open_in_memory().unwrap();
    let fetcher = FakeFetcher::default();

    // Signed by another key while claiming the trusted one.
    fetcher.serve(
        &at("a.example"),
        Ok(home_record(&other, &key, &at("evil.example"), 50)),
    );
    assert!(matches!(
        refresh_home(&store, &fetcher, &t).await.unwrap(),
        Refresh::Unverified { home, .. } if home == at("a.example")
    ));
    assert_eq!(store.learned_home(B).unwrap(), None);

    fetcher.serve(&at("a.example"), Err("connection refused".into()));
    assert!(matches!(
        refresh_home(&store, &fetcher, &t).await.unwrap(),
        Refresh::Unverified { reason, .. } if reason == "connection refused"
    ));
    assert_eq!(current_home(&store, &t).unwrap(), at("a.example"));
}

/// Serves `record`, after another refresh (a `claim` run beside the daemon,
/// say) stored `meanwhile`.
struct Overtaken {
    store: Store,
    key: String,
    meanwhile: String,
    record: String,
}

impl HomeFetcher for Overtaken {
    fn fetch_record<'a>(
        &'a self,
        _home: &'a str,
        _board: &'a str,
        _key: &'a str,
    ) -> BoxFut<'a, Result<String, String>> {
        Box::pin(async move {
            let other = verify_home_record(&self.meanwhile, &self.key, B).unwrap();
            self.store.set_learned_home(&other, 1).unwrap();
            Ok(self.record.clone())
        })
    }
}

#[tokio::test]
async fn a_refresh_is_judged_against_what_another_one_stored_meanwhile() {
    let (k, key) = board_key(7);
    let t = ticket(&key, "a.example");
    let refresh = |since: i64, meanwhile: (&'static str, i64)| {
        let fetcher = Overtaken {
            store: Store::open_in_memory().unwrap(),
            key: key.clone(),
            meanwhile: home_record(&k, &key, &at(meanwhile.0), meanwhile.1),
            record: home_record(&k, &key, &at("b.example"), since),
        };
        let t = t.clone();
        async move {
            let r = refresh_home(&fetcher.store, &fetcher, &t).await.unwrap();
            (r, current_home(&fetcher.store, &t).unwrap())
        }
    };
    // The same since, another home: a fork, and neither replaces the other.
    let (r, kept) = refresh(5, ("c.example", 5)).await;
    match r {
        Refresh::Fork { a, b } => assert_eq!([a, b], [at("c.example"), at("b.example")]),
        other => panic!("{other:?}"),
    }
    assert_eq!(kept, at("c.example"));
    // A newer record stored meanwhile is the one to follow.
    let (r, kept) = refresh(5, ("c.example", 6)).await;
    assert!(
        matches!(&r, Refresh::Changed { to, .. } if *to == at("c.example")),
        "{r:?}"
    );
    assert_eq!(kept, at("c.example"));
    // An older one is replaced.
    let (r, kept) = refresh(5, ("c.example", 4)).await;
    assert!(
        matches!(&r, Refresh::Changed { to, .. } if *to == at("b.example")),
        "{r:?}"
    );
    assert_eq!(kept, at("b.example"));
}
