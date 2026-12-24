//! The handshakes in progress, and which one goes when there is no room for
//! another (threat model section 6).
//!
//! Which machine is dialing is not known until its handshake ends, so there
//! is no telling known and unknown machines apart here. What is known is the
//! address the first packet came from, and, for a sender that came back with
//! the token it was sent, that it really is there. So a sender that never
//! finishes the handshakes it starts from one [`Source`] loses its own first:
//! the one given up comes from the source that holds the most.
//!
//! That bounds a source, not a person. Behind a relay a source is a key, and
//! keys cost nothing. So relayed handshakes may take any free place, but when
//! all places are taken and more than half of the handshakes, the new one
//! counted, are relayed, one of those goes. However many keys there are, they
//! push out no machine that dials directly while such machines hold no more
//! than half of the places. One sender can still have many sources, so this
//! makes crowding out other machines harder, not impossible, and it protects
//! machines behind a relay less than those that dial directly.

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv6Addr};

use iroh::PublicKey;
use iroh::endpoint::IncomingAddr;
use tokio::task::AbortHandle;

/// Where a handshake comes from. One sender may have many: see the module
/// text.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Source {
    /// An IPv4 address, or the first address of an IPv6 /64: one site has
    /// all of a /64, and may have many.
    Ip(IpAddr),
    /// A relay passed it on, for the endpoint that signed in there. Its key
    /// costs nothing to make. The relay is not the source: one sender would
    /// then compete with every machine behind the same relay.
    Relayed(PublicKey),
    /// Any other transport. This endpoint has none.
    Other,
}

impl Source {
    pub fn of(addr: &IncomingAddr) -> Self {
        match addr {
            IncomingAddr::Ip(addr) => Source::Ip(match addr.ip().to_canonical() {
                IpAddr::V6(ip) => {
                    let site = ip.to_bits() & (u128::MAX << 64);
                    IpAddr::V6(Ipv6Addr::from_bits(site))
                }
                v4 => v4,
            }),
            IncomingAddr::Relay { endpoint_id, .. } => Source::Relayed(*endpoint_id),
            _ => Source::Other,
        }
    }

    fn is_relayed(&self) -> bool {
        matches!(self, Source::Relayed(_))
    }
}

#[derive(Debug)]
struct Running {
    source: Source,
    /// Whether the sender showed that it receives at its address.
    validated: bool,
    task: AbortHandle,
}

#[derive(Debug, Default)]
pub struct Handshakes {
    /// Oldest first.
    running: VecDeque<Running>,
}

impl Handshakes {
    /// How many are in progress.
    pub fn count(&mut self) -> usize {
        self.running.retain(|h| !h.task.is_finished());
        self.running.len()
    }

    /// Give up what it takes for one more, from `source`, to be within `max`:
    /// a relayed one when, the new one counted, more than half are relayed.
    pub fn make_room(&mut self, max: usize, source: &Source) {
        let max = max.max(1);
        let share = (max / 2).max(1);
        while self.count() >= max {
            let relayed = self.running.iter().filter(|h| h.source.is_relayed());
            let over = relayed.count() + usize::from(source.is_relayed()) > share;
            let running = self.running.iter().map(|h| (&h.source, h.validated));
            let gone = victim(running, source, over).and_then(|i| self.running.remove(i));
            if let Some(h) = gone {
                h.task.abort();
            }
        }
    }

    pub fn push(&mut self, source: Source, validated: bool, task: AbortHandle) {
        self.running.push_back(Running {
            source,
            validated,
            task,
        });
    }
}

/// Which of `running`, oldest first, to give up for a new one from `new`:
/// of those with no validated address, if there are any, the oldest from the
/// source that holds the most, the new one counted. With `relayed`, only one
/// that came through a relay.
fn victim<'a>(
    running: impl Iterator<Item = (&'a Source, bool)> + Clone,
    new: &Source,
    relayed: bool,
) -> Option<usize> {
    let mut held: HashMap<&Source, usize> = HashMap::from([(new, 1)]);
    for (source, _) in running.clone() {
        *held.entry(source).or_default() += 1;
    }
    running
        .enumerate()
        .filter(|(_, (source, _))| !relayed || source.is_relayed())
        .max_by_key(|(i, (source, validated))| {
            (!validated, held.get(source), std::cmp::Reverse(*i))
        })
        .map(|(i, _)| i)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(addr: &str) -> Source {
        Source::of(&IncomingAddr::Ip(
            (addr.parse::<IpAddr>().unwrap(), 1).into(),
        ))
    }

    /// `given_up` of `running`, oldest first, for one from `new`.
    fn given_up(running: &[(&Source, bool)], new: &Source) -> usize {
        victim(running.iter().copied(), new, false).unwrap()
    }

    #[test]
    fn a_source_is_an_ipv4_address_an_ipv6_64_or_a_relayed_endpoint() {
        assert_ne!(ip("192.0.2.1"), ip("192.0.2.2"));
        assert_eq!(ip("192.0.2.1"), ip("::ffff:192.0.2.1"));
        assert_eq!(ip("2001:db8:0:1::1"), ip("2001:db8:0:1:ffff::2"));
        assert_ne!(ip("2001:db8:0:1::1"), ip("2001:db8:0:2::1"));
        let relayed = |seed: u8, url: &str| {
            Source::of(&IncomingAddr::Relay {
                url: url.parse().unwrap(),
                endpoint_id: iroh::SecretKey::from_bytes(&[seed; 32]).public(),
            })
        };
        let (a, b) = ("https://a.example", "https://b.example");
        assert_eq!(relayed(1, a), relayed(1, b));
        assert_ne!(relayed(1, a), relayed(2, a));
    }

    #[test]
    fn the_source_that_holds_the_most_gives_one_up_its_oldest() {
        let (a, b, c) = (ip("192.0.2.1"), ip("192.0.2.2"), ip("192.0.2.3"));
        // The oldest of all is b's only one, and stays.
        let running = [(&b, true), (&a, true), (&a, true), (&c, true)];
        assert_eq!(given_up(&running, &ip("192.0.2.4")), 1);
        assert_eq!(given_up(&running, &a), 1);
        // All hold one: a new one from c costs c its own.
        let running = [(&a, true), (&b, true), (&c, true)];
        assert_eq!(given_up(&running, &c), 2);
        // Nobody holds more than another: the oldest.
        assert_eq!(given_up(&running, &ip("192.0.2.4")), 0);
    }

    fn relayed(seed: u8) -> Source {
        Source::of(&IncomingAddr::Relay {
            url: "https://relay.example".parse().unwrap(),
            endpoint_id: iroh::SecretKey::from_bytes(&[seed; 32]).public(),
        })
    }

    /// Start one from `source`, with eight places.
    fn start(handshakes: &mut Handshakes, source: Source) -> tokio::task::JoinHandle<()> {
        handshakes.make_room(8, &source);
        let task = tokio::spawn(std::future::pending::<()>());
        handshakes.push(source, true, task.abort_handle());
        task
    }

    /// Which of `tasks` were not given up.
    async fn left(tasks: &[tokio::task::JoinHandle<()>]) -> Vec<bool> {
        // Those given up end.
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }
        tasks.iter().map(|t| !t.is_finished()).collect()
    }

    #[tokio::test]
    async fn relayed_handshakes_use_free_places_and_give_back_those_over_half() {
        let mut handshakes = Handshakes::default();
        let h = &mut handshakes;
        let mut direct = vec![start(h, ip("192.0.2.1"))];
        // Each is a source of its own. Seven places are free.
        let mut through: Vec<_> = (0..7).map(|seed| start(h, relayed(seed))).collect();
        assert_eq!(left(&through).await, [true; 7]);
        // Full: the next ones cost those before them, not the direct one.
        through.extend((7..100).map(|seed| start(h, relayed(seed))));
        assert_eq!(h.count(), 8);
        assert_eq!(left(&through[93..]).await, [true; 7]);
        // Machines that dial directly get their half back.
        direct.extend((2..5).map(|n| start(h, ip(&format!("192.0.2.{n}")))));
        through.push(start(h, relayed(100)));
        assert_eq!(left(&direct).await, [true; 4]);
        assert_eq!(left(&through[..97]).await, [false; 97]);
        assert_eq!(left(&through[97..]).await, [true; 4]);
        assert_eq!(h.count(), 8);
    }

    #[tokio::test]
    async fn relayed_handshakes_leave_half_of_the_places_to_direct_ones() {
        let mut handshakes = Handshakes::default();
        let h = &mut handshakes;
        let direct: Vec<_> = (1..9)
            .map(|n| start(h, ip(&format!("192.0.2.{n}"))))
            .collect();
        let through: Vec<_> = (0..100).map(|seed| start(h, relayed(seed))).collect();
        // Those over half can go, the oldest first. The others stay.
        assert_eq!(left(&direct[..4]).await, [false; 4]);
        assert_eq!(left(&direct[4..]).await, [true; 4]);
        assert_eq!(left(&through[96..]).await, [true; 4]);
        assert_eq!(h.count(), 8);
    }

    #[test]
    fn an_address_nobody_validated_goes_first() {
        let (a, b, c) = (ip("192.0.2.1"), ip("192.0.2.2"), ip("192.0.2.3"));
        let running = [
            (&a, true),
            (&a, true),
            (&a, true),
            (&b, false),
            (&c, false),
            (&c, false),
        ];
        assert_eq!(given_up(&running, &a), 4);
        assert_eq!(given_up(&running[..4], &a), 3);
        assert_eq!(given_up(&running[..3], &b), 0);
    }

    #[tokio::test]
    async fn what_is_given_up_ends_and_what_ended_is_not_counted() {
        let task = || tokio::spawn(std::future::pending::<()>());
        let mut handshakes = Handshakes::default();
        let (a, b, c) = (ip("192.0.2.1"), ip("192.0.2.2"), ip("192.0.2.3"));
        let tasks = [task(), task(), task()];
        for (task, source) in tasks.iter().zip([&b, &a, &a]) {
            handshakes.push(source.clone(), true, task.abort_handle());
        }
        handshakes.make_room(4, &c);
        assert_eq!(handshakes.count(), 3);
        handshakes.make_room(3, &c);
        assert_eq!(handshakes.count(), 2);
        let [first, second, third] = tasks;
        assert!(second.await.unwrap_err().is_cancelled());
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        assert_eq!(handshakes.count(), 1);
        assert!(!third.is_finished());
    }
}
