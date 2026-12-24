//! The wake events on their way to the machines that read for an agent.
//!
//! An event is a hint: the reader looks at the inbox, whatever the event
//! says, and also does so on a timer. So one event per agent is enough, and
//! one that is lost costs a delay. Each machine therefore gets its events
//! one after another, and what comes meanwhile waits here, at most
//! [`MAX_WAITING`] and the newest for each agent. A machine that takes no
//! events, or cannot be reached, holds up no other and one task here.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use caravanserai_core::jcs;

/// The most events that wait for one machine.
pub const MAX_WAITING: usize = 64;

/// The most machines sent to at once: as many as may read here.
pub const MAX_SENDING: usize = super::readers::MAX_MACHINES;

/// An event for `agent` on `board`.
#[derive(Debug, Clone)]
pub struct Event {
    pub board: String,
    pub agent: String,
    pub body: Arc<jcs::Value>,
}

#[derive(Debug, Default)]
pub struct Outbox {
    /// What waits for each machine a task sends to now, oldest first.
    sending: Mutex<HashMap<String, VecDeque<Event>>>,
}

impl Outbox {
    /// Have `event` sent to `machine`. `true`: no task sends to it yet, so
    /// start one, which sends what [`Outbox::next`] returns until that is
    /// `None`. An event there is no room for is left out.
    pub fn push(&self, machine: &str, event: Event) -> bool {
        let mut sending = self.lock();
        let Some(waiting) = sending.get_mut(machine) else {
            let room = sending.len() < MAX_SENDING;
            if room {
                sending.insert(machine.to_owned(), VecDeque::from([event]));
            }
            return room;
        };
        let same = |e: &&mut Event| e.board == event.board && e.agent == event.agent;
        if let Some(older) = waiting.iter_mut().find(same) {
            older.body = event.body;
        } else if waiting.len() < MAX_WAITING {
            waiting.push_back(event);
        }
        false
    }

    /// The next event for `machine`. After `None` its task is done.
    pub fn next(&self, machine: &str) -> Option<Event> {
        let mut sending = self.lock();
        let event = sending.get_mut(machine).and_then(VecDeque::pop_front);
        if event.is_none() {
            sending.remove(machine);
        }
        event
    }

    /// `machine` cannot be reached: leave out what waits for it.
    pub fn clear(&self, machine: &str) {
        if let Some(waiting) = self.lock().get_mut(machine) {
            waiting.clear();
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, VecDeque<Event>>> {
        self.sending.lock().expect("outbox lock")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(agent: &str, dseq: i64) -> Event {
        Event {
            board: "B".into(),
            agent: agent.into(),
            body: Arc::new(jcs::Value::String(dseq.to_string())),
        }
    }

    fn next(o: &Outbox, machine: &str) -> Option<(String, jcs::Value)> {
        o.next(machine).map(|e| (e.agent, (*e.body).clone()))
    }

    fn some(agent: &str, dseq: i64) -> Option<(String, jcs::Value)> {
        Some((agent.into(), jcs::Value::String(dseq.to_string())))
    }

    #[test]
    fn a_machine_has_one_task_and_gets_the_newest_event_for_each_agent() {
        let o = Outbox::default();
        assert!(o.push("m", event("a", 1)));
        assert_eq!(next(&o, "m"), some("a", 1));
        // While that is sent, more come.
        for dseq in 2..100 {
            assert!(!o.push("m", event("a", dseq)));
            assert!(!o.push("m", event("b", dseq)));
        }
        assert!(o.push("other", event("a", 1)));
        assert_eq!(next(&o, "m"), some("a", 99));
        assert_eq!(next(&o, "m"), some("b", 99));
        assert_eq!(next(&o, "m"), None);
        // The task ended, so the next event starts another.
        assert!(o.push("m", event("a", 100)));
        // What waits for a machine that cannot be reached is left out.
        o.clear("m");
        assert_eq!(next(&o, "m"), None);
        assert_eq!(next(&o, "other"), some("a", 1));
        assert_eq!(next(&o, "other"), None);
        assert!(o.lock().is_empty());
    }

    #[test]
    fn what_waits_and_the_machines_sent_to_are_bounded() {
        let o = Outbox::default();
        for i in 0..2 * MAX_WAITING {
            assert_eq!(o.push("m", event(&format!("a{i}"), 1)), i == 0);
        }
        assert_eq!(std::iter::from_fn(|| o.next("m")).count(), MAX_WAITING);
        for i in 0..MAX_SENDING {
            assert!(o.push(&format!("m{i}"), event("a", 1)));
        }
        assert!(!o.push("one more", event("a", 1)));
        assert_eq!(o.lock().len(), MAX_SENDING);
        // One that ends makes room.
        while o.next("m0").is_some() {}
        assert!(o.push("one more", event("a", 1)));
    }
}
