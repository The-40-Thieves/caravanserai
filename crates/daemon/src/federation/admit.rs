//! Which connections and frames this machine takes (threat model section 6).
//!
//! A machine key costs nothing to make, and the daemon cannot see the host's
//! peer policy, so a limit per key alone would let a sender with many keys
//! have a full allowance for each. Every machine is therefore in one of two
//! classes:
//!
//! * **Known**: in the last [`KNOWN_FOR`] the host allowed one of its calls,
//!   or it answered a request this machine sent. It has its own allowance
//!   ([`super::rate`]), and all known machines share [`MAX_OPEN`] open frames
//!   and [`MAX_CONNECTIONS`] connections.
//! * **Unknown**: every other machine. All of them together share one small
//!   allowance, so a thousand keys get no more than one, and once a
//!   connection is open they take nothing from the known ones.
//!
//! Until its handshake ends, a connection is in neither class: the machine is
//! not known yet. Those have places of their own ([`super::handshakes`]).
//!
//! A new peer starts out unknown, so it has to fit in the shared allowance
//! until its first call is allowed. That is one call, and a peer asks again
//! until it gets an answer.
//!
//! A connection over its cap is not refused while another of its class has
//! nothing open: the one used longest ago is closed instead. Unknown machines
//! may hold more connections than open frames, so one of theirs always can
//! be, and a new peer always gets in. A machine takes its connections along
//! when it changes class, and the class it enters makes room the same way. One
//! with a frame open is closed only once the frame is done.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::Notify;

use super::rate::FrameRate;

/// The most frames from known machines open at once.
pub const MAX_OPEN: usize = 512;

/// The most connections known machines may hold open.
pub const MAX_CONNECTIONS: usize = 512;

/// The most connections one machine may hold open: a daemon keeps one, and
/// its one-shot commands dial their own.
pub const MAX_CONNECTIONS_PER_MACHINE: usize = 8;

/// The most handshakes in progress. A half-open one takes little, and too
/// few places would let a stranger's push out a known machine's. At the cap
/// one is given up: [`super::handshakes`].
pub const MAX_HANDSHAKES: usize = 1_024;

/// How many handshakes may be in progress before a new sender must first
/// show that it receives at the address it sends from.
pub const MAX_UNVALIDATED_HANDSHAKES: usize = 32;

/// How long a handshake may take.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a known machine's connection stays open with no frame on it:
/// longer than the two minutes between a daemon's own inbox reads.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Frames per second from all unknown machines together, and the most at
/// once.
pub const UNKNOWN_FRAMES_PER_SECOND: f64 = 20.0;
pub const UNKNOWN_BURST: f64 = 40.0;

/// The most frames from unknown machines open at once.
pub const MAX_UNKNOWN_OPEN: usize = 32;

/// The most connections unknown machines may hold open. More than
/// [`MAX_UNKNOWN_OPEN`], so one of them always has nothing open.
pub const MAX_UNKNOWN_CONNECTIONS: usize = 64;

/// [`IDLE_TIMEOUT`] for an unknown machine.
pub const UNKNOWN_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

/// How long an unknown machine may take to send a frame, and to take the
/// reply.
pub const UNKNOWN_FRAME_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a machine stays known. The same as the time it stays an agent's
/// reader, which its polling renews.
pub const KNOWN_FOR: Duration = Duration::from_secs(10 * 60);

/// The most machines remembered as known.
pub const MAX_KNOWN: usize = 1_024;

/// The limits above, so tests can lower them.
#[derive(Debug, Clone)]
pub struct Limits {
    pub open: usize,
    pub connections: usize,
    pub connections_per_machine: usize,
    pub handshakes: usize,
    pub unvalidated_handshakes: usize,
    pub handshake_timeout: Duration,
    pub idle: Duration,
    pub unknown_per_second: f64,
    pub unknown_burst: f64,
    pub unknown_open: usize,
    pub unknown_connections: usize,
    pub unknown_idle: Duration,
    pub unknown_frame_timeout: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            open: MAX_OPEN,
            connections: MAX_CONNECTIONS,
            connections_per_machine: MAX_CONNECTIONS_PER_MACHINE,
            handshakes: MAX_HANDSHAKES,
            unvalidated_handshakes: MAX_UNVALIDATED_HANDSHAKES,
            handshake_timeout: HANDSHAKE_TIMEOUT,
            idle: IDLE_TIMEOUT,
            unknown_per_second: UNKNOWN_FRAMES_PER_SECOND,
            unknown_burst: UNKNOWN_BURST,
            unknown_open: MAX_UNKNOWN_OPEN,
            unknown_connections: MAX_UNKNOWN_CONNECTIONS,
            unknown_idle: UNKNOWN_IDLE_TIMEOUT,
            unknown_frame_timeout: UNKNOWN_FRAME_TIMEOUT,
        }
    }
}

#[derive(Debug)]
struct Conn {
    machine: String,
    /// Frames admitted on it and not yet done with.
    open: usize,
    /// When it was accepted, or last had a frame.
    used: Instant,
    /// Told when the connection has to close to make room.
    evict: Arc<Notify>,
}

/// What is open now, for tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stats {
    pub connections: usize,
    /// Open frames from known machines, and from unknown ones.
    pub open: usize,
    pub unknown_open: usize,
}

/// The connections, open frames and known machines of one endpoint.
#[derive(Debug)]
pub struct Admission {
    limits: Limits,
    /// One bucket per machine.
    rate: FrameRate,
    /// The one bucket unknown machines share, under [`SHARED`].
    unknown: FrameRate,
    /// Open frames from known machines.
    open: usize,
    known: HashMap<String, Instant>,
    conns: HashMap<u64, Conn>,
    next: u64,
}

/// The key of the shared bucket.
const SHARED: &str = "";

impl Admission {
    pub fn new(limits: Limits) -> Self {
        Admission {
            unknown: FrameRate::new(
                limits.unknown_per_second,
                limits.unknown_burst,
                limits.unknown_open,
            ),
            limits,
            rate: FrameRate::default(),
            open: 0,
            known: HashMap::new(),
            conns: HashMap::new(),
            next: 0,
        }
    }

    pub fn limits(&self) -> &Limits {
        &self.limits
    }

    /// Another allowance per machine.
    pub fn set_rate(&mut self, rate: FrameRate) {
        self.rate = rate;
    }

    pub fn stats(&self) -> Stats {
        Stats {
            connections: self.conns.len(),
            open: self.open,
            unknown_open: self.unknown.open(SHARED),
        }
    }

    pub fn is_known(&self, machine: &str, now: Instant) -> bool {
        self.known
            .get(machine)
            .is_some_and(|at| now.saturating_duration_since(*at) < KNOWN_FOR)
    }

    /// `machine` is known from `now`: call it when the host allowed one of
    /// its calls, or when it answered a request of ours.
    pub fn note_known(&mut self, machine: &str, now: Instant) {
        let changes = !self.is_known(machine, now);
        if self.known.len() >= MAX_KNOWN && !self.known.contains_key(machine) {
            self.known
                .retain(|_, at| now.saturating_duration_since(*at) < KNOWN_FOR);
            let oldest = self.known.iter().min_by_key(|(_, at)| **at);
            if let Some(m) = oldest
                .filter(|_| self.known.len() >= MAX_KNOWN)
                .map(|(m, _)| m.clone())
            {
                self.known.remove(&m);
            }
        }
        self.known.insert(machine.to_owned(), now);
        if changes {
            self.keep_caps(now);
        }
    }

    /// Take a new connection from `machine`: its number, and what tells it
    /// to close. `None`: refuse it, there is no room and none can be made.
    pub fn connect(&mut self, machine: &str, now: Instant) -> Option<(u64, Arc<Notify>)> {
        let own = self.conns.values().filter(|c| c.machine == machine).count();
        if own >= self.limits.connections_per_machine {
            self.evict(|c| c.machine == machine)?;
        }
        self.make_room(self.is_known(machine, now), 1, now)?;
        let id = self.next;
        self.next += 1;
        let evict = Arc::new(Notify::new());
        self.conns.insert(
            id,
            Conn {
                machine: machine.to_owned(),
                open: 0,
                used: now,
                evict: evict.clone(),
            },
        );
        Some((id, evict))
    }

    /// Close connections of one class until `more` fit within its cap.
    /// `None`: too many have a frame open.
    fn make_room(&mut self, known: bool, more: usize, now: Instant) -> Option<()> {
        let max = if known {
            self.limits.connections
        } else {
            self.limits.unknown_connections
        };
        if self.conns.len() + more <= max {
            return Some(());
        }
        let class: Vec<u64> = self
            .conns
            .iter()
            .filter(|(_, c)| self.is_known(&c.machine, now) == known)
            .map(|(id, _)| *id)
            .collect();
        for _ in max..class.len() + more {
            self.evict_from(&class)?;
        }
        Some(())
    }

    /// Bring both classes back within their caps, as far as connections with
    /// nothing open allow: machines may have changed class.
    fn keep_caps(&mut self, now: Instant) {
        for known in [true, false] {
            let _ = self.make_room(known, 0, now);
        }
    }

    fn evict(&mut self, which: impl Fn(&Conn) -> bool) -> Option<()> {
        let ids: Vec<u64> = self
            .conns
            .iter()
            .filter(|(_, c)| which(c))
            .map(|(id, _)| *id)
            .collect();
        self.evict_from(&ids)
    }

    /// Close the connection of `ids` used longest ago among those with
    /// nothing open. It is forgotten at once, so no frame is admitted on it
    /// while it closes.
    fn evict_from(&mut self, ids: &[u64]) -> Option<()> {
        let oldest = ids
            .iter()
            .filter_map(|id| self.conns.get(id).map(|c| (id, c)))
            .filter(|(_, c)| c.open == 0)
            .min_by_key(|(id, c)| (c.used, **id))
            .map(|(id, _)| *id)?;
        self.conns.remove(&oldest)?.evict.notify_one();
        Some(())
    }

    /// The connection closed.
    pub fn disconnect(&mut self, id: u64) {
        self.conns.remove(&id);
    }

    /// Admit one frame on connection `id`: whether its machine is known, to
    /// be handed back to [`Admission::done`]. `None`: drop the frame.
    pub fn admit(&mut self, id: u64, now: Instant) -> Option<bool> {
        let machine = self.conns.get(&id)?.machine.clone();
        let known = self.is_known(&machine, now);
        if known {
            if self.open >= self.limits.open || !self.rate.allow(&machine, now) {
                return None;
            }
            self.open += 1;
        } else {
            // The shared allowance first: a machine it refuses gets no
            // bucket of its own.
            if !self.unknown.allow(SHARED, now) {
                return None;
            }
            if !self.rate.allow(&machine, now) {
                self.unknown.done(SHARED);
                return None;
            }
        }
        if let Some(c) = self.conns.get_mut(&id) {
            c.open += 1;
            c.used = now;
        }
        Some(known)
    }

    /// A frame admitted on connection `id` is done with. `known` is what
    /// [`Admission::admit`] returned: the class may have changed since.
    pub fn done(&mut self, id: u64, machine: &str, known: bool, now: Instant) {
        self.rate.done(machine);
        if known {
            self.open = self.open.saturating_sub(1);
        } else {
            self.unknown.done(SHARED);
        }
        if let Some(c) = self.conns.get_mut(&id) {
            c.open = c.open.saturating_sub(1);
            c.used = now;
            if c.open == 0 {
                let _ = self.make_room(self.is_known(machine, now), 0, now);
            }
        }
    }

    /// How long connection `id` may stay open if no frame comes, or `None`
    /// when it has to close now.
    pub fn idle(&self, id: u64, now: Instant) -> Option<Duration> {
        let c = self.conns.get(&id)?;
        let limit = if self.is_known(&c.machine, now) {
            self.limits.idle
        } else {
            self.limits.unknown_idle
        };
        if c.open > 0 {
            return Some(limit);
        }
        limit
            .checked_sub(now.saturating_duration_since(c.used))
            .filter(|left| !left.is_zero())
    }

    /// Forget what is kept for machines that went quiet.
    pub fn sweep(&mut self, now: Instant) {
        self.rate.sweep(now);
        self.unknown.sweep(now);
        self.known
            .retain(|_, at| now.saturating_duration_since(*at) < KNOWN_FOR);
        self.keep_caps(now);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn small() -> Limits {
        Limits {
            open: 4,
            connections: 4,
            connections_per_machine: 2,
            unknown_per_second: 0.0,
            unknown_burst: 6.0,
            unknown_open: 2,
            unknown_connections: 3,
            ..Limits::default()
        }
    }

    #[test]
    fn many_unknown_machines_get_no_more_than_one() {
        let t = Instant::now();
        for keys in [1usize, 50] {
            let mut a = Admission::new(Limits::default());
            let mut taken = 0;
            for i in 0..2_000 {
                let machine = format!("m{}", i % keys);
                let (id, _) = a.connect(&machine, t).unwrap();
                if let Some(known) = a.admit(id, t) {
                    taken += 1;
                    a.done(id, &machine, known, t);
                }
            }
            assert_eq!(taken, UNKNOWN_BURST as usize, "{keys} keys");
            assert!(a.stats().connections <= MAX_UNKNOWN_CONNECTIONS);
        }
    }

    #[test]
    fn unknown_machines_take_nothing_from_a_known_one() {
        let t = Instant::now();
        let mut a = Admission::new(small());
        a.note_known("peer", t);
        let (peer, evicted) = a.connect("peer", t).unwrap();
        // Unknown machines use up everything they can.
        for i in 0..20 {
            if let Some((id, _)) = a.connect(&format!("s{i}"), t) {
                let _ = a.admit(id, t);
            }
        }
        assert_eq!(a.stats().unknown_open, 2);
        // The peer's connection is untouched, and it is served.
        for _ in 0..4 {
            assert_eq!(a.admit(peer, t), Some(true));
        }
        assert_eq!(a.admit(peer, t), None, "the cap for known machines");
        a.done(peer, "peer", true, t);
        assert_eq!(a.admit(peer, t), Some(true));
        assert!(a.connect("peer", t).is_some());
        drop(evicted);
    }

    #[test]
    fn a_known_machine_at_the_documented_rate_loses_nothing() {
        let mut a = Admission::new(Limits::default());
        let start = Instant::now();
        a.note_known("peer", start);
        let (id, _) = a.connect("peer", start).unwrap();
        let (stranger, _) = a.connect("stranger", start).unwrap();
        for i in 0..2_000u64 {
            // 200 per second for ten seconds.
            let now = start + Duration::from_millis(5 * i);
            let known = a.admit(id, now).expect("within the rate");
            a.done(id, "peer", known, now);
            while let Some(k) = a.admit(stranger, now) {
                a.done(stranger, "stranger", k, now);
            }
        }
    }

    #[test]
    fn a_new_connection_closes_the_one_used_longest_ago() {
        let t = Instant::now();
        let at = |s| t + Duration::from_secs(s);
        let mut a = Admission::new(small());
        let (busy, _) = a.connect("a", at(0)).unwrap();
        a.admit(busy, at(0)).unwrap();
        let (old, evicted) = a.connect("b", at(1)).unwrap();
        a.connect("c", at(2)).unwrap();
        // At the cap: b's goes, not a's, which has a frame open.
        let (new, _) = a.connect("d", at(3)).unwrap();
        assert_eq!(a.stats().connections, 3);
        assert!(futures::FutureExt::now_or_never(evicted.notified()).is_some());
        // Nothing is admitted on it while it closes.
        assert_eq!(a.admit(old, at(3)), None);
        assert!(a.admit(new, at(3)).is_some());
    }

    #[test]
    fn a_machine_that_becomes_known_counts_against_the_known_connections() {
        let t = Instant::now();
        let at = |s| t + Duration::from_secs(s);
        // Room for four known connections.
        let mut a = Admission::new(small());
        let mut conns = Vec::new();
        for i in 0..4 {
            let machine = format!("m{i}");
            let (id, evicted) = a.connect(&machine, at(i)).unwrap();
            a.note_known(&machine, at(i));
            conns.push((id, evicted));
        }
        // m0 has a frame open, so m1's goes when a fifth becomes known.
        a.admit(conns[0].0, at(4)).unwrap();
        let (fifth, _) = a.connect("m4", at(5)).unwrap();
        assert_eq!(a.stats().connections, 5);
        let known = a.admit(fifth, at(5)).unwrap();
        a.note_known("m4", at(5));
        assert_eq!(a.stats().connections, 4);
        assert!(futures::FutureExt::now_or_never(conns[1].1.notified()).is_some());
        a.done(fifth, "m4", known, at(5));
        assert_eq!(a.stats().connections, 4);
    }

    #[test]
    fn a_connection_over_the_cap_closes_when_its_frame_is_done() {
        let t = Instant::now();
        let mut a = Admission::new(Limits {
            connections: 1,
            ..small()
        });
        let mut open = Vec::new();
        for machine in ["a", "b"] {
            let (id, evicted) = a.connect(machine, t).unwrap();
            open.push((id, a.admit(id, t).unwrap(), evicted));
        }
        a.note_known("a", t);
        a.note_known("b", t);
        // Both have a frame open, and it is not cut off.
        assert_eq!(a.stats().connections, 2);
        a.done(open[0].0, "a", open[0].1, t);
        assert_eq!(a.stats().connections, 1);
        assert!(futures::FutureExt::now_or_never(open[0].2.notified()).is_some());
        a.done(open[1].0, "b", open[1].1, t);
        assert_eq!(a.stats().connections, 1);
    }

    #[test]
    fn machines_no_longer_known_count_against_the_unknown_connections() {
        let t = Instant::now();
        // Room for four known connections, and three unknown ones.
        let mut a = Admission::new(small());
        for i in 0..4 {
            let machine = format!("m{i}");
            a.note_known(&machine, t);
            a.connect(&machine, t + Duration::from_secs(i)).unwrap();
        }
        let late = t + KNOWN_FOR;
        a.sweep(late - Duration::from_millis(1));
        assert_eq!(a.stats().connections, 4);
        a.sweep(late);
        assert_eq!(a.stats().connections, 3);
        assert_eq!(a.admit(0, late), None, "the one used longest ago went");
        // Between two sweeps, a new connection makes the same room.
        let mut a = Admission::new(small());
        for i in 0..4 {
            let machine = format!("m{i}");
            a.note_known(&machine, t);
            a.connect(&machine, t).unwrap();
        }
        a.connect("new", late).unwrap();
        assert_eq!(a.stats().connections, 3);
    }

    #[test]
    fn a_machine_over_its_connections_loses_its_own_oldest() {
        let t = Instant::now();
        let mut a = Admission::new(small());
        a.note_known("a", t);
        a.note_known("b", t);
        let (b, _) = a.connect("b", t).unwrap();
        let (first, _) = a.connect("a", t).unwrap();
        let (second, _) = a.connect("a", t).unwrap();
        a.connect("a", t).unwrap();
        assert_eq!(a.admit(first, t), None);
        assert!(a.admit(b, t).is_some());
        // With frames open on all of its own, it gets no more.
        a.admit(second, t).unwrap();
        let (third, _) = (3u64, ());
        a.admit(third, t).unwrap();
        assert!(a.connect("a", t).is_none());
    }

    #[test]
    fn room_comes_back_whatever_class_the_machine_is_in_by_then() {
        let t = Instant::now();
        let mut a = Admission::new(small());
        let (id, _) = a.connect("a", t).unwrap();
        // Admitted as unknown, and known when it ends.
        let known = a.admit(id, t).unwrap();
        a.note_known("a", t);
        a.done(id, "a", known, t);
        // Admitted as known, and unknown when it ends.
        let known = a.admit(id, t).unwrap();
        assert!(known);
        let late = t + KNOWN_FOR;
        assert!(!a.is_known("a", late));
        a.done(id, "a", known, late);
        // The connection went first.
        let known = a.admit(id, t).unwrap();
        a.disconnect(id);
        a.done(id, "a", known, t);
        assert_eq!(
            a.stats(),
            Stats {
                connections: 0,
                open: 0,
                unknown_open: 0
            }
        );
        a.sweep(t + Duration::from_secs(3_600));
        assert!(a.rate.is_empty() && a.known.is_empty());
    }

    #[test]
    fn an_idle_connection_ends_after_its_class_limit() {
        let t = Instant::now();
        let mut a = Admission::new(Limits::default());
        let (id, _) = a.connect("a", t).unwrap();
        assert_eq!(a.idle(id, t), Some(UNKNOWN_IDLE_TIMEOUT));
        assert_eq!(a.idle(id, t + UNKNOWN_IDLE_TIMEOUT), None);
        let known = a.admit(id, t).unwrap();
        assert!(a.idle(id, t + UNKNOWN_IDLE_TIMEOUT).is_some(), "in use");
        a.note_known("a", t);
        a.done(id, "a", known, t);
        assert_eq!(a.idle(id, t), Some(IDLE_TIMEOUT));
        assert_eq!(a.idle(id, t + IDLE_TIMEOUT), None);
    }

    #[test]
    fn the_known_machines_are_bounded_and_the_oldest_goes_first() {
        let t = Instant::now();
        let mut a = Admission::new(Limits::default());
        for i in 0..=MAX_KNOWN as u64 {
            a.note_known(&format!("m{i}"), t + Duration::from_millis(i));
        }
        let now = t + Duration::from_secs(2);
        assert_eq!(a.known.len(), MAX_KNOWN);
        assert!(!a.is_known("m0", now) && a.is_known("m1", now));
    }

    #[test]
    fn unknown_machines_within_their_rate_never_fill_their_replay_table() {
        use caravanserai_core::federation::{MAX_SEEN_UNKNOWN, Seen};
        let mut a = Admission::new(Limits::default());
        let mut seen = Seen::new();
        let start = Instant::now();
        let (id, _) = a.connect("a", start).unwrap();
        let mut n = 0usize;
        // The worst case: every open frame ends as the window begins.
        let held: Vec<bool> = std::iter::from_fn(|| a.admit(id, start)).collect();
        assert_eq!(held.len(), MAX_UNKNOWN_OPEN);
        for ms in (2_000..=602_000).step_by(10) {
            let now = start + Duration::from_millis(ms);
            if ms == 2_000 {
                for known in &held {
                    a.done(id, "a", *known, now);
                    n += 1;
                    assert!(seen.insert_unknown("a", &n.to_string(), ms as i64));
                }
            }
            while let Some(known) = a.admit(id, now) {
                a.done(id, "a", known, now);
                n += 1;
                assert!(seen.insert_unknown("a", &n.to_string(), ms as i64), "{n}");
            }
        }
        // And the room is no larger than that needs.
        assert!(n > MAX_SEEN_UNKNOWN - 10 && n <= MAX_SEEN_UNKNOWN, "{n}");
    }
}
