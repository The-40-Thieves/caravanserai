//! A test host: in-memory SQLite, configurable policies and clock, and a
//! driver that plays the shell's part (transactions, expire-first, cascades).

#![allow(dead_code)]

use caravanserai_core::jcs::{self, Value};
use caravanserai_core::{
    Admission, Approval, Board, Cascade, Committed, Ed25519Signer, EdgeList, Error, Host,
    HostError, Limited, Refusal, Sent, Signer, Sql, WakeEvent,
};
use rusqlite::types::ValueRef;
use std::collections::{HashMap, HashSet};

pub const BOARD_ID: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
pub const T0: i64 = 1_797_000_000_000;

pub struct TestHost {
    pub db: rusqlite::Connection,
    pub now: i64,
    pub edges: HashSet<(String, String, String)>,
    /// What the policy lists for any agent; `None` for one that cannot list.
    pub listed: Option<EdgeList>,
    pub rate_limited: HashMap<String, u64>,
    /// Every admission request, in order.
    pub admitted: Vec<Admission>,
    /// The limit a rate_limited refusal names.
    pub limit_name: Option<String>,
    pub approvals: HashMap<String, Approval>,
    pub sql_calls: usize,
    /// Text bytes returned by every SQL call.
    pub sql_bytes: usize,
    /// Peer policy: `(machine key_id, agent_id)` pairs allowed.
    pub peers: HashSet<(String, String)>,
    /// Every peer policy call, with the SQL call count when it was made.
    pub peer_calls: Vec<(String, String, usize)>,
}

impl TestHost {
    pub fn new() -> Self {
        TestHost {
            db: rusqlite::Connection::open_in_memory().unwrap(),
            now: T0,
            edges: HashSet::new(),
            listed: None,
            rate_limited: HashMap::new(),
            admitted: Vec::new(),
            limit_name: None,
            approvals: HashMap::new(),
            sql_calls: 0,
            sql_bytes: 0,
            peers: HashSet::new(),
            peer_calls: Vec::new(),
        }
    }

    pub fn peer_allow(&mut self, machine: &str, agent: &str) {
        self.peers.insert((machine.into(), agent.into()));
    }

    pub fn peer_revoke(&mut self, machine: &str, agent: &str) {
        self.peers.remove(&(machine.into(), agent.into()));
    }

    pub fn allow(&mut self, sender: &str, recipient: &str, action: &str) {
        self.edges
            .insert((sender.into(), recipient.into(), action.into()));
    }

    pub fn revoke(&mut self, sender: &str, recipient: &str, action: &str) {
        self.edges
            .remove(&(sender.into(), recipient.into(), action.into()));
    }
}

impl Host for TestHost {
    fn sql(&mut self, statement: &str, params: &[Sql]) -> Result<Vec<Vec<Sql>>, HostError> {
        self.sql_calls += 1;
        let mut stmt = self
            .db
            .prepare_cached(statement)
            .map_err(|e| HostError(e.to_string()))?;
        let params: Vec<rusqlite::types::Value> = params
            .iter()
            .map(|p| match p {
                Sql::Null => rusqlite::types::Value::Null,
                Sql::Int(n) => rusqlite::types::Value::Integer(*n),
                Sql::Text(s) => rusqlite::types::Value::Text(s.clone()),
            })
            .collect();
        let cols = stmt.column_count();
        let mut rows = stmt
            .query(rusqlite::params_from_iter(params))
            .map_err(|e| HostError(e.to_string()))?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(|e| HostError(e.to_string()))? {
            let mut r = Vec::with_capacity(cols);
            for i in 0..cols {
                r.push(
                    match row.get_ref(i).map_err(|e| HostError(e.to_string()))? {
                        ValueRef::Null => Sql::Null,
                        ValueRef::Integer(n) => Sql::Int(n),
                        ValueRef::Text(t) => {
                            self.sql_bytes += t.len();
                            Sql::Text(String::from_utf8_lossy(t).into_owned())
                        }
                        other => {
                            return Err(HostError(format!("unexpected column type {other:?}")));
                        }
                    },
                );
            }
            out.push(r);
        }
        Ok(out)
    }

    fn now(&mut self) -> i64 {
        self.now
    }

    fn edge(&mut self, sender: &str, recipient: &str, action: &str) -> bool {
        self.edges
            .contains(&(sender.into(), recipient.into(), action.into()))
    }

    fn edges(&mut self, _agent: &str) -> Result<EdgeList, HostError> {
        Ok(self.listed.clone().unwrap_or_default())
    }

    fn admit(&mut self, request: &Admission) -> Result<(), Limited> {
        self.admitted.push(request.clone());
        match self.rate_limited.get(&request.sender) {
            Some(ms) => Err(Limited {
                retry_after_ms: *ms,
                limit: self.limit_name.clone(),
            }),
            None => Ok(()),
        }
    }

    fn approve(&mut self, stored: &Value) -> Approval {
        let id = match stored {
            Value::Object(m) => {
                m.iter()
                    .find(|(k, _)| k == "message_id")
                    .and_then(|(_, v)| match v {
                        Value::String(s) => Some(s.clone()),
                        _ => None,
                    })
            }
            _ => None,
        };
        id.and_then(|id| self.approvals.get(&id).cloned())
            .unwrap_or(Approval::Allow)
    }

    fn peer(&mut self, machine: &str, agent: &str) -> bool {
        self.peer_calls
            .push((machine.into(), agent.into(), self.sql_calls));
        self.peers.contains(&(machine.into(), agent.into()))
    }
}

/// Run `f` in one transaction: commit on `Ok`, roll back on `Err`.
pub fn tx<T>(
    host: &mut TestHost,
    f: impl FnOnce(&mut TestHost) -> Result<T, Error>,
) -> Result<T, Error> {
    host.db.execute_batch("BEGIN").unwrap();
    let r = f(host);
    host.db
        .execute_batch(if r.is_ok() { "COMMIT" } else { "ROLLBACK" })
        .unwrap();
    r
}

pub struct Fixture {
    pub host: TestHost,
    pub board: Board<Ed25519Signer>,
    /// Every committed receipt, in order (the shell's view).
    pub receipts: Vec<String>,
    pub wake: Vec<WakeEvent>,
}

/// What the driver saw for one client send.
#[derive(Debug)]
pub enum Outcome {
    Receipt(String),
    Duplicate(String),
    Refused(Refusal),
}

impl Outcome {
    pub fn receipt(&self) -> &str {
        match self {
            Outcome::Receipt(r) | Outcome::Duplicate(r) => r,
            Outcome::Refused(r) => panic!("refused: {} {}", r.code, r.message),
        }
    }
    pub fn code(&self) -> &str {
        match self {
            Outcome::Refused(r) => r.code,
            other => panic!("not refused: {other:?}"),
        }
    }
    pub fn refusal(&self) -> &Refusal {
        match self {
            Outcome::Refused(r) => r,
            other => panic!("not refused: {other:?}"),
        }
    }
    pub fn detail(&self, name: &str) -> Value {
        self.refusal()
            .details
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.clone())
            .unwrap_or(Value::Null)
    }
}

impl Fixture {
    pub fn new() -> Self {
        Self::with_key(&[7; 32])
    }

    /// A board whose key comes from `seed`.
    pub fn with_key(seed: &[u8; 32]) -> Self {
        let mut host = TestHost::new();
        let board = Board::new(BOARD_ID, Ed25519Signer::from_seed(seed)).unwrap();
        tx(&mut host, |h| board.init(h, &[7; 16])).unwrap();
        Fixture {
            host,
            board,
            receipts: Vec::new(),
            wake: Vec::new(),
        }
    }

    pub fn key(&self) -> String {
        self.board.signer().key_id()
    }

    fn record(&mut self, c: Committed) {
        self.receipts.push(c.receipt);
        self.wake.extend(c.wake);
    }

    /// Send as `agent` the way a shell would.
    pub fn send(&mut self, agent: &str, envelope: &str) -> Outcome {
        let value = jcs::parse(envelope.as_bytes()).expect("test envelope parses");
        self.send_value(agent, &value)
    }

    pub fn send_value(&mut self, agent: &str, value: &Value) -> Outcome {
        self.write(None, agent, value)
    }

    /// Run a `forward` frame's envelope as machine `machine` speaking for
    /// `agent`, the way a home's shell would.
    pub fn forward(&mut self, machine: &str, agent: &str, envelope: &str) -> Outcome {
        let value = jcs::parse(envelope.as_bytes()).expect("test envelope parses");
        self.write(Some(machine), agent, &value)
    }

    fn write(&mut self, machine: Option<&str>, agent: &str, value: &Value) -> Outcome {
        for _ in 0..3 {
            let board = &self.board;
            let r = tx(&mut self.host, |h| match machine {
                Some(m) => board.forward(h, m, agent, value),
                None => board.send(h, agent, value),
            });
            match r {
                Ok(Sent::Committed(c)) => {
                    let r = c.receipt.clone();
                    let cascades = c.cascades;
                    self.record(c);
                    if cascades {
                        self.drain_cascades();
                    }
                    return Outcome::Receipt(r);
                }
                Ok(Sent::Duplicate(r)) => return Outcome::Duplicate(r),
                Ok(Sent::ExpireFirst(card)) => {
                    self.expire(&card);
                }
                Err(Error::Refused(r)) => return Outcome::Refused(r),
                Err(Error::Host(e)) => panic!("{e}"),
            }
        }
        panic!("expire-first did not settle");
    }

    pub fn expire(&mut self, card: &str) -> bool {
        let board = &self.board;
        match tx(&mut self.host, |h| board.expire(h, card)).unwrap() {
            Some(c) => {
                self.record(c);
                true
            }
            None => false,
        }
    }

    pub fn drain_cascades(&mut self) {
        loop {
            let board = &self.board;
            match tx(&mut self.host, |h| board.cascade_next(h)).unwrap() {
                Cascade::Committed(c) => self.record(c),
                Cascade::Dropped => {}
                Cascade::Empty => break,
            }
        }
    }

    pub fn receipt_values(&self) -> Vec<Value> {
        self.receipts
            .iter()
            .map(|r| jcs::parse(r.as_bytes()).unwrap())
            .collect()
    }

    pub fn query_all(&mut self, sql: &str) -> Vec<Vec<Sql>> {
        self.host.sql(sql, &[]).unwrap()
    }

    pub fn query_one(&mut self, sql: &str) -> Vec<Sql> {
        self.host
            .sql(sql, &[])
            .unwrap()
            .into_iter()
            .next()
            .unwrap_or_default()
    }
}

/// Build an envelope from parts. `extra` is spliced in as raw JSON members.
pub fn env(message_id: &str, recipient: &str, kind: &str, extra: &str, payload: &str) -> String {
    let extra = if extra.is_empty() {
        String::new()
    } else {
        format!(",{extra}")
    };
    format!(
        r#"{{"v":1,"board":"{BOARD_ID}","message_id":"{message_id}","recipient":"{recipient}","kind":"{kind}","payload":{payload}{extra}}}"#
    )
}

pub fn card_env(message_id: &str, kind: &str, card: &str, payload: &str) -> String {
    env(
        message_id,
        "@board",
        kind,
        &format!(r#""card":{card}"#),
        payload,
    )
}

pub fn get<'a>(v: &'a Value, path: &[&str]) -> &'a Value {
    let mut cur = v;
    for p in path {
        cur = match cur {
            Value::Object(m) => m
                .iter()
                .find(|(k, _)| k == p)
                .map(|(_, v)| v)
                .unwrap_or(&Value::Null),
            _ => &Value::Null,
        };
    }
    cur
}

pub fn parse(s: &str) -> Value {
    jcs::parse(s.as_bytes()).unwrap()
}

pub fn num(v: &Value) -> i64 {
    match v {
        Value::Number(x) => *x as i64,
        other => panic!("not a number: {other:?}"),
    }
}

pub fn text(v: &Value) -> &str {
    match v {
        Value::String(s) => s,
        other => panic!("not a string: {other:?}"),
    }
}
