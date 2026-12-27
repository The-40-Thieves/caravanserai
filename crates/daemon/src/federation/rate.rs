//! How many frames one machine may send this one (threat model section 6).
//!
//! Anyone who can reach the endpoint can open a connection and sign frames
//! with a key of its own, and peer policy runs only later, at the host. So
//! the limit is on the connection's endpoint ID, and is asked before a frame
//! is read or its signature checked.
//!
//! A peer can also open streams and never finish them, or never read a
//! reply, so the frames still open are counted and capped too: from the
//! stream's start until its reply was delivered or given up.

use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Frames per second from one peer, and the most it may send at once.
pub const FRAMES_PER_SECOND: f64 = 200.0;

/// The most frames from one peer open at once: every stream iroh lets one
/// connection hold open, 100 of each kind.
pub const MAX_OPEN_PER_MACHINE: usize = 200;

/// How often buckets that have filled up again are forgotten.
const SWEEP: Duration = Duration::from_secs(1);

#[derive(Debug)]
struct Bucket {
    tokens: f64,
    at: Instant,
    /// Frames admitted and not yet done with.
    open: usize,
}

/// One token bucket per peer.
#[derive(Debug)]
pub struct FrameRate {
    per_second: f64,
    burst: f64,
    max_open: usize,
    buckets: HashMap<String, Bucket>,
    swept: Option<Instant>,
}

impl Default for FrameRate {
    fn default() -> Self {
        Self::new(FRAMES_PER_SECOND, FRAMES_PER_SECOND, MAX_OPEN_PER_MACHINE)
    }
}

impl FrameRate {
    pub fn new(per_second: f64, burst: f64, max_open: usize) -> Self {
        FrameRate {
            per_second,
            burst,
            max_open,
            buckets: HashMap::new(),
            swept: None,
        }
    }

    /// Take one frame from `peer`'s allowance at `now`. `false`: it is over
    /// its rate, or has too many frames open, so drop the frame. After `true`,
    /// call [`FrameRate::done`] once the frame is done with.
    pub fn allow(&mut self, peer: &str, now: Instant) -> bool {
        if self
            .swept
            .is_none_or(|at| now.saturating_duration_since(at) >= SWEEP)
        {
            self.sweep(now);
        }
        let (per_second, burst) = (self.per_second, self.burst);
        let bucket = self.buckets.entry(peer.to_owned()).or_insert(Bucket {
            tokens: burst,
            at: now,
            open: 0,
        });
        bucket.tokens = refilled(bucket, per_second, burst, now);
        bucket.at = now;
        if bucket.tokens < 1.0 || bucket.open >= self.max_open {
            return false;
        }
        bucket.tokens -= 1.0;
        bucket.open += 1;
        true
    }

    /// One of `peer`'s admitted frames is done with.
    pub fn done(&mut self, peer: &str) {
        if let Some(b) = self.buckets.get_mut(peer) {
            b.open = b.open.saturating_sub(1);
        }
    }

    /// A frame [`FrameRate::allow`] admitted from `peer` did not come: it is
    /// done with, and does not count.
    pub fn give_back(&mut self, peer: &str) {
        self.done(peer);
        if let Some(b) = self.buckets.get_mut(peer) {
            b.tokens = (b.tokens + 1.0).min(self.burst);
        }
    }

    /// `peer`'s open frames.
    pub fn open(&self, peer: &str) -> usize {
        self.buckets.get(peer).map_or(0, |b| b.open)
    }

    /// Peers with a bucket now.
    pub fn len(&self) -> usize {
        self.buckets.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buckets.is_empty()
    }

    /// Forget full buckets: a new one starts full, so nothing is lost, and
    /// machines that came and went take no memory. Runs as frames arrive;
    /// the transport also calls it on a timer, for when none do.
    pub fn sweep(&mut self, now: Instant) {
        self.swept = Some(now);
        let (per_second, burst) = (self.per_second, self.burst);
        self.buckets
            .retain(|_, b| b.open > 0 || refilled(b, per_second, burst, now) < burst);
        if self.buckets.capacity() > 4 * self.buckets.len().max(64) {
            self.buckets.shrink_to_fit();
        }
    }
}

fn refilled(bucket: &Bucket, per_second: f64, burst: f64, now: Instant) -> f64 {
    let idle = now.saturating_duration_since(bucket.at).as_secs_f64();
    (bucket.tokens + idle * per_second).min(burst)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_peer_gets_its_burst_then_its_rate() {
        let mut rate = FrameRate::new(200.0, 200.0, usize::MAX);
        let t = Instant::now();
        assert_eq!((0..500).filter(|_| rate.allow("a", t)).count(), 200);
        // Half a second refills half the rate.
        let t = t + Duration::from_millis(500);
        assert_eq!((0..500).filter(|_| rate.allow("a", t)).count(), 100);
        // Idle time never saves up more than the burst.
        let t = t + Duration::from_secs(60);
        assert_eq!((0..500).filter(|_| rate.allow("a", t)).count(), 200);
    }

    #[test]
    fn a_frame_given_back_does_not_count() {
        let mut rate = FrameRate::new(1.0, 3.0, 1);
        let t = Instant::now();
        for _ in 0..10 {
            assert!(rate.allow("a", t));
            rate.give_back("a");
        }
        let mut one = || {
            let more = rate.allow("a", t);
            rate.done("a");
            more
        };
        assert_eq!((0..10).filter(|_| one()).count(), 3);
        // It never makes more than the burst, nor a bucket.
        let t = t + Duration::from_secs(60);
        assert!(rate.allow("a", t));
        rate.give_back("a");
        rate.give_back("a");
        assert_eq!(rate.buckets["a"].tokens, 3.0);
        rate.give_back("b");
        assert_eq!(rate.len(), 1);
    }

    #[test]
    fn one_peer_over_its_rate_does_not_slow_another() {
        let mut rate = FrameRate::default();
        let t = Instant::now();
        while rate.allow("a", t) {}
        assert!(rate.allow("b", t));
    }

    #[test]
    fn an_idle_peer_is_forgotten_and_a_limited_one_is_not() {
        let mut rate = FrameRate::new(1.0, 10.0, usize::MAX);
        let t = Instant::now();
        for i in 0..1_000 {
            assert!(rate.allow(&format!("once-{i}"), t));
            rate.done(&format!("once-{i}"));
        }
        while rate.allow("busy", t) {}
        assert_eq!(rate.len(), 1_001);
        // After two seconds the thousand are full again; "busy" has 2 of 10.
        let t = t + Duration::from_secs(2);
        assert_eq!((0..10).filter(|_| rate.allow("busy", t)).count(), 2);
        assert_eq!(rate.len(), 1);
    }

    #[test]
    fn a_sweep_with_no_new_frame_empties_the_table() {
        let mut rate = FrameRate::default();
        let t = Instant::now();
        for i in 0..1_000 {
            assert!(rate.allow(&format!("once-{i}"), t));
            rate.done(&format!("once-{i}"));
        }
        rate.sweep(t + Duration::from_secs(2));
        assert!(rate.is_empty());
        assert!(rate.buckets.capacity() < 256);
    }

    #[test]
    fn open_frames_are_capped_and_outlive_a_sweep() {
        let mut rate = FrameRate::new(200.0, 200.0, 2);
        let t = Instant::now();
        assert!(rate.allow("a", t) && rate.allow("a", t));
        // The bucket is full again, but the two frames are still open.
        let t = t + Duration::from_secs(60);
        rate.sweep(t);
        assert!(!rate.allow("a", t));
        assert!(rate.allow("b", t));
        rate.done("a");
        assert!(rate.allow("a", t));
    }

    #[test]
    fn a_peer_within_its_rate_never_fills_the_replay_table() {
        use caravanserai_core::federation::{MAX_SEEN_PER_PEER, Seen};
        let mut rate = FrameRate::default();
        let mut seen = Seen::new();
        let start = Instant::now();
        let mut id = 0;
        let mut insert = |ms: u64| {
            id += 1;
            assert!(seen.insert("a", &id.to_string(), ms as i64), "id {id}");
            seen.len()
        };
        // The worst case: a full set of unfinished frames, all finished as
        // the window begins, then the burst, then the full rate.
        assert_eq!((0..500).filter(|_| rate.allow("a", start)).count(), 200);
        let mut most = 0;
        for ms in (2_000..=612_000).step_by(5) {
            let now = start + Duration::from_millis(ms);
            if ms == 2_000 {
                for _ in 0..200 {
                    rate.done("a");
                    insert(ms);
                }
            }
            while rate.allow("a", now) {
                rate.done("a");
                most = most.max(insert(ms));
            }
        }
        // And the cap is no larger than that needs.
        assert!(most > MAX_SEEN_PER_PEER - 10, "{most}");
    }
}
