//! The machines that get an agent's wake events (spec/v1.md section 12.5,
//! "Wake events"): each one whose query for that agent peer policy allowed
//! in the last [`READER_MS`].
//!
//! Only an allowed query adds an entry, so machines peer policy does not
//! know take no memory here. A machine may name any agent its policy row
//! matches, and a row may match them all, so the entries are capped too.
//!
//! Queries of one machine overlap, and their answers may come back in any
//! order. An answer therefore counts only while its [`Ask`] is open and no
//! refusal came for the same reader meanwhile: an allowed answer from before
//! a policy change must not bring back the reader the change took off.

use std::collections::HashMap;
use std::sync::Mutex;

/// How long a machine stays an agent's reader after its last allowed query.
pub const READER_MS: i64 = 10 * 60 * 1000;

/// The most `(board, agent)` pairs one machine reads for.
pub const MAX_PER_MACHINE: usize = 1_000;

/// The most machines that read for an agent here.
pub const MAX_MACHINES: usize = 1_024;

/// `(board, agent)`.
type Pair = (String, String);

#[derive(Debug)]
struct Open {
    machine: String,
    pair: Pair,
    refused: bool,
}

#[derive(Debug, Default)]
struct State {
    /// Per machine: what it reads for, and until when.
    machines: HashMap<String, HashMap<Pair, i64>>,
    /// Queries the host has not answered yet. The transport's cap on open
    /// frames bounds them.
    asks: HashMap<u64, Open>,
    next: u64,
}

#[derive(Debug, Default)]
pub struct Readers {
    state: Mutex<State>,
}

/// One query on its way to the host. Dropping it says nothing about the
/// reader.
#[derive(Debug)]
pub struct Ask<'a> {
    readers: &'a Readers,
    id: u64,
    at: i64,
}

impl Readers {
    /// `machine` asks for `agent` on `board` at `now`. Call it before the
    /// host is asked.
    pub fn ask(&self, board: &str, agent: &str, machine: &str, now: i64) -> Ask<'_> {
        let mut state = self.lock();
        let id = state.next;
        state.next += 1;
        state.asks.insert(
            id,
            Open {
                machine: machine.to_owned(),
                pair: (board.to_owned(), agent.to_owned()),
                refused: false,
            },
        );
        Ask {
            readers: self,
            id,
            at: now,
        }
    }

    /// The machines reading `(board, agent)` at `now`.
    pub fn of(&self, board: &str, agent: &str, now: i64) -> Vec<String> {
        let pair = (board.to_owned(), agent.to_owned());
        self.lock()
            .machines
            .iter()
            .filter(|(_, pairs)| pairs.get(&pair).is_some_and(|until| *until > now))
            .map(|(machine, _)| machine.clone())
            .collect()
    }

    /// Forget the readers whose time has passed.
    pub fn sweep(&self, now: i64) {
        let mut state = self.lock();
        state.machines.retain(|_, pairs| {
            pairs.retain(|_, until| *until > now);
            !pairs.is_empty()
        });
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().expect("readers lock")
    }
}

impl Ask<'_> {
    /// Peer policy allowed the query: the machine reads for the agent, from
    /// the time it asked.
    pub fn allowed(self) {
        let mut state = self.readers.lock();
        let Some(open) = state.asks.remove(&self.id).filter(|o| !o.refused) else {
            return;
        };
        let until = self.at + READER_MS;
        if !state.machines.contains_key(&open.machine) && state.machines.len() >= MAX_MACHINES {
            let last = |pairs: &HashMap<Pair, i64>| pairs.values().max().copied();
            let gone = state
                .machines
                .iter()
                .min_by_key(|(_, pairs)| last(pairs))
                .map(|(m, _)| m.clone());
            gone.map(|m| state.machines.remove(&m));
        }
        let pairs = state.machines.entry(open.machine).or_default();
        if !pairs.contains_key(&open.pair) && pairs.len() >= MAX_PER_MACHINE {
            let gone = pairs
                .iter()
                .min_by_key(|(_, until)| **until)
                .map(|(p, _)| p.clone());
            gone.map(|p| pairs.remove(&p));
        }
        // An older query may be answered last.
        let entry = pairs.entry(open.pair).or_insert(until);
        *entry = until.max(*entry);
    }

    /// Peer policy refused the query: the machine stops reading for the
    /// agent now, whatever its other open queries are answered.
    pub fn refused(self) {
        let mut state = self.readers.lock();
        let Some(open) = state.asks.remove(&self.id) else {
            return;
        };
        for other in state.asks.values_mut() {
            if other.machine == open.machine && other.pair == open.pair {
                other.refused = true;
            }
        }
        if let Some(pairs) = state.machines.get_mut(&open.machine) {
            pairs.remove(&open.pair);
            if pairs.is_empty() {
                state.machines.remove(&open.machine);
            }
        }
    }
}

impl Drop for Ask<'_> {
    fn drop(&mut self) {
        self.readers.lock().asks.remove(&self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sizes(r: &Readers) -> (usize, usize) {
        let s = r.lock();
        (s.machines.values().map(HashMap::len).sum(), s.asks.len())
    }

    #[test]
    fn readers_expire_and_can_be_refused() {
        let r = Readers::default();
        r.ask("B", "bob", "m1", 0).allowed();
        r.ask("B", "bob", "m2", 5).allowed();
        let mut now = r.of("B", "bob", 10);
        now.sort();
        assert_eq!(now, ["m1", "m2"]);
        r.ask("B", "bob", "m1", 10).refused();
        assert_eq!(r.of("B", "bob", 10), ["m2"]);
        // An expired reader gets nothing, and the sweep removes it.
        assert_eq!(r.of("B", "bob", READER_MS + 4), ["m2"]);
        assert!(r.of("B", "bob", READER_MS + 5).is_empty());
        r.sweep(READER_MS + 5);
        assert_eq!(sizes(&r), (0, 0));
    }

    #[test]
    fn a_query_that_is_not_allowed_leaves_nothing() {
        let r = Readers::default();
        for i in 0..100 {
            r.ask("B", &format!("a{i}"), "m", 0).refused();
            drop(r.ask("B", &format!("a{i}"), "m", 0));
        }
        assert_eq!(sizes(&r), (0, 0));
    }

    #[test]
    fn an_older_answer_does_not_bring_back_a_refused_reader() {
        let r = Readers::default();
        let old = r.ask("B", "bob", "m", 0);
        let other = r.ask("B", "carol", "m", 0);
        r.ask("B", "bob", "m", 1).refused();
        old.allowed();
        other.allowed();
        assert!(r.of("B", "bob", 2).is_empty());
        assert_eq!(r.of("B", "carol", 2), ["m"]);
        // A query made after the refusal counts.
        r.ask("B", "bob", "m", 3).allowed();
        assert_eq!(r.of("B", "bob", 4), ["m"]);
        // And an older answer never shortens the time.
        let old = r.ask("B", "bob", "m", 4);
        r.ask("B", "bob", "m", 100).allowed();
        old.allowed();
        assert_eq!(r.of("B", "bob", READER_MS + 99), ["m"]);
    }

    #[test]
    fn the_table_is_bounded_and_the_soonest_to_expire_goes_first() {
        let r = Readers::default();
        for i in 0..=MAX_PER_MACHINE as i64 {
            r.ask("B", &format!("a{i}"), "m", i).allowed();
        }
        assert_eq!(sizes(&r).0, MAX_PER_MACHINE);
        assert!(r.of("B", "a0", 1).is_empty());
        assert_eq!(r.of("B", "a1", 1), ["m"]);
        for i in 0..MAX_MACHINES as i64 {
            r.ask("B", "bob", &format!("m{i}"), 10_000 + i).allowed();
        }
        let machines = r.lock().machines.len();
        assert_eq!(machines, MAX_MACHINES);
        // "m" was the first to expire.
        assert!(r.of("B", "a1", 1).is_empty());
    }
}
