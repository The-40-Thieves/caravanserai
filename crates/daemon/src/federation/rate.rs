//! How many frames one machine may send this one (threat model section 6).
//!
//! Anyone who can reach the endpoint can open a connection and sign frames
//! with a key of its own, and peer policy runs only later, at the host. So
//! the limit is on the connection's endpoint ID, and is asked before a frame
//! is read or its signature checked.

use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Frames per second from one peer, and the most it may send at once.
pub const FRAMES_PER_SECOND: f64 = 200.0;

/// How often buckets that have filled up again are forgotten.
const SWEEP: Duration = Duration::from_secs(1);

#[derive(Debug)]
struct Bucket {
    tokens: f64,
    at: Instant,
}

/// One token bucket per peer.
#[derive(Debug)]
pub struct FrameRate {
    per_second: f64,
    burst: f64,
    buckets: HashMap<String, Bucket>,
    swept: Option<Instant>,
}

impl Default for FrameRate {
    fn default() -> Self {
        Self::new(FRAMES_PER_SECOND, FRAMES_PER_SECOND)
    }
}

impl FrameRate {
    pub fn new(per_second: f64, burst: f64) -> Self {
        FrameRate {
            per_second,
            burst,
            buckets: HashMap::new(),
            swept: None,
        }
    }

    /// Take one frame from `peer`'s allowance at `now`. `false`: it is over
    /// its rate, so drop the frame.
    pub fn allow(&mut self, peer: &str, now: Instant) -> bool {
        self.sweep(now);
        let (per_second, burst) = (self.per_second, self.burst);
        let bucket = self.buckets.entry(peer.to_owned()).or_insert(Bucket {
            tokens: burst,
            at: now,
        });
        bucket.tokens = refilled(bucket, per_second, burst, now);
        bucket.at = now;
        if bucket.tokens < 1.0 {
            return false;
        }
        bucket.tokens -= 1.0;
        true
    }

    /// Peers with a bucket now.
    pub fn len(&self) -> usize {
        self.buckets.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buckets.is_empty()
    }

    /// Forget full buckets: a new one starts full, so nothing is lost, and
    /// machines that came and went take no memory.
    fn sweep(&mut self, now: Instant) {
        if let Some(at) = self.swept
            && now.saturating_duration_since(at) < SWEEP
        {
            return;
        }
        self.swept = Some(now);
        let (per_second, burst) = (self.per_second, self.burst);
        self.buckets
            .retain(|_, b| refilled(b, per_second, burst, now) < burst);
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
        let mut rate = FrameRate::default();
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
    fn one_peer_over_its_rate_does_not_slow_another() {
        let mut rate = FrameRate::default();
        let t = Instant::now();
        while rate.allow("a", t) {}
        assert!(rate.allow("b", t));
    }

    #[test]
    fn an_idle_peer_is_forgotten_and_a_limited_one_is_not() {
        let mut rate = FrameRate::new(1.0, 10.0);
        let t = Instant::now();
        for i in 0..1_000 {
            assert!(rate.allow(&format!("once-{i}"), t));
        }
        while rate.allow("busy", t) {}
        assert_eq!(rate.len(), 1_001);
        // After two seconds the thousand are full again; "busy" has 2 of 10.
        let t = t + Duration::from_secs(2);
        assert_eq!((0..10).filter(|_| rate.allow("busy", t)).count(), 2);
        assert_eq!(rate.len(), 1);
    }
}
