//! Finding a board's current home (spec/v1.md sections 12.2 to 12.4).
//!
//! The current home is the learned home in the store if there is one, else
//! the ticket's. [`refresh_home`] asks the current home for its newest home
//! record, checks it against the ticket's board key, and keeps the record
//! with the highest `since`. The daemon calls it when a wake socket closes
//! with 4403 and when a board call is refused with `moved`.

use std::time::Duration;

use caravanserai_core::{HomeChoice, Ticket, choose_home, verify_home_record};

use crate::http::Clients;
use crate::store::{Store, StoreError};
use crate::{BoxFut, Endpoint};

/// The largest home record the daemon reads.
const RECORD_LIMIT: usize = 64 * 1024;

/// Fetches a home's newest home record: `GET {home}/home` with no token for
/// an HTTPS home, a `query` for `home` for an iroh one. `board` and
/// `board_key` come from the ticket.
pub trait HomeFetcher: Send + Sync {
    fn fetch_record<'a>(
        &'a self,
        home: &'a str,
        board: &'a str,
        board_key: &'a str,
    ) -> BoxFut<'a, Result<String, String>>;
}

/// [`HomeFetcher`] over HTTPS.
#[derive(Debug, Clone)]
pub struct HttpFetcher {
    clients: Clients,
    endpoint: Endpoint,
}

impl HttpFetcher {
    pub fn new(endpoint: Endpoint) -> Result<Self, String> {
        let clients = Clients::new(|b| b.timeout(Duration::from_secs(15)))?;
        Ok(HttpFetcher { clients, endpoint })
    }
}

impl HomeFetcher for HttpFetcher {
    fn fetch_record<'a>(
        &'a self,
        home: &'a str,
        _board: &'a str,
        _board_key: &'a str,
    ) -> BoxFut<'a, Result<String, String>> {
        Box::pin(async move {
            if home.starts_with("iroh:") {
                return Err(
                    "an iroh home is asked over iroh, and this daemon has no iroh endpoint".into(),
                );
            }
            let url = format!("{}/home", self.endpoint.url(home));
            let response = self
                .clients
                .for_url(&url)
                .get(&url)
                .header("accept", "application/json")
                .send()
                .await
                .map_err(|e| format!("GET {url}: {e}"))?;
            let status = response.status();
            if !status.is_success() {
                return Err(format!("GET {url}: HTTP {status}"));
            }
            // Read in chunks and stop past the limit, so a large (or
            // endless chunked) body is never buffered whole.
            let mut response = response;
            let mut body = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|e| format!("GET {url}: {e}"))?
            {
                if body.len().saturating_add(chunk.len()) > RECORD_LIMIT {
                    return Err(format!(
                        "GET {url}: the record is larger than {RECORD_LIMIT} bytes"
                    ));
                }
                body.extend_from_slice(&chunk);
            }
            String::from_utf8(body).map_err(|_| format!("GET {url}: not UTF-8"))
        })
    }
}

/// The board's current home: the learned one, else the ticket's.
pub fn current_home(store: &Store, ticket: &Ticket) -> Result<String, StoreError> {
    Ok(store
        .learned_home(&ticket.board)?
        .map_or_else(|| ticket.home.clone(), |h| h.home))
}

/// What [`refresh_home`] found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refresh {
    /// The home has not changed.
    Same(String),
    /// A newer record names another home. It is stored.
    Changed { from: String, to: String },
    /// Two valid records share the highest `since` and name different
    /// homes. Route to neither (section 12.3).
    Fork { a: String, b: String },
    /// Nothing new could be verified: the fetch failed, or no record
    /// checked out. The current home stays.
    Unverified { home: String, reason: String },
}

/// Ask the current home for its record and keep the newest valid one.
pub async fn refresh_home(
    store: &Store,
    fetcher: &dyn HomeFetcher,
    ticket: &Ticket,
) -> Result<Refresh, StoreError> {
    let board = ticket.board.clone();
    let stored = store.call(move |s| s.learned_home(&board)).await?;
    let current = stored
        .as_ref()
        .map_or_else(|| ticket.home.clone(), |h| h.home.clone());
    let fetched = match fetcher
        .fetch_record(&current, &ticket.board, &ticket.key)
        .await
    {
        Ok(text) => text,
        Err(reason) => {
            return Ok(Refresh::Unverified {
                home: current,
                reason,
            });
        }
    };
    if let Err(reason) = verify_home_record(&fetched, &ticket.key, &ticket.board) {
        tracing::warn!(board = %ticket.board, home = %current, %reason, "the home served a record that does not verify");
    }
    let mut records = vec![fetched.as_str()];
    if let Some(s) = &stored {
        records.push(s.record.as_str());
    }
    match choose_home(records, &ticket.key, &ticket.board) {
        HomeChoice::None => Ok(Refresh::Unverified {
            home: current,
            reason: "no home record verified".into(),
        }),
        HomeChoice::Fork(a, b) => Ok(Refresh::Fork {
            a: a.home,
            b: b.home,
        }),
        HomeChoice::Home(record) => {
            // Another refresh may have stored a record since `stored` was
            // read, so what the store holds now is what counts.
            let r = record.clone();
            let (home, since) = store
                .call(move |s| s.set_learned_home(&r, crate::now_ms()))
                .await?;
            if since == record.since && home != record.home {
                Ok(Refresh::Fork {
                    a: home,
                    b: record.home,
                })
            } else if home == current {
                Ok(Refresh::Same(current))
            } else {
                Ok(Refresh::Changed {
                    from: current,
                    to: home,
                })
            }
        }
    }
}
