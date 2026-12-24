//! The event log (THE-2031): one JSON line per board event this daemon
//! saw or made, for agent-graph to read and join on the card ID.
//!
//! Three events are written:
//!
//! * `delivered`: an inbox delivery the daemon handed on to an agent;
//! * `sent`: a board write that committed, made by the daemon (a claim, the
//!   heartbeat that confirms one, a pre-push heartbeat) or by a spawned
//!   session through the MCP proxy (a send, claim, heartbeat, transition or
//!   link);
//! * `released`: a pickup the daemon ended because the agent lost the card, or
//!   claimed it again later.
//!
//! A line names the board, agent, kind, card, sequence numbers and times.
//! It never carries a payload or a message body: the log is for joining,
//! not for reading what agents wrote. The log is off unless the config has
//! an `[event_log]` section. A write that fails is logged as a warning and
//! never stops the daemon.
//!
//! The file rotates by size: when a line would take `events.jsonl` past
//! `max_bytes`, it becomes `events.1.jsonl`, older files move up one, and
//! the file past `keep` is deleted.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::Value;

use crate::api::{InboxItem, Receipt};
use crate::store::Pickup;

/// The default size at which the log rotates: 10 MiB.
pub const DEFAULT_MAX_BYTES: u64 = 10 * 1024 * 1024;
/// The default number of rotated files kept.
pub const DEFAULT_KEEP: u32 = 5;

/// Where and how the event log is written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventLogConfig {
    /// The live file. Rotated files sit beside it.
    pub path: PathBuf,
    /// The size past which the live file rotates.
    pub max_bytes: u64,
    /// How many rotated files are kept. 0 keeps none.
    pub keep: u32,
}

/// One line of the log. `None` fields are left out of the line.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Event {
    /// The line format's version.
    pub v: u8,
    /// When the daemon wrote the line, in milliseconds since the epoch.
    pub at: i64,
    pub board: String,
    pub agent: String,
    /// `delivered`, `sent` or `released`.
    pub event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lease_epoch: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// The board's sequence number from the receipt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    /// The delivery sequence number, for `delivered`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dseq: Option<i64>,
    /// The delivery epoch, for `delivered`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch: Option<String>,
    /// The board time the write committed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub committed_at: Option<i64>,
    /// The session the event belongs to, when the daemon knows it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    /// Why a pickup was released.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn text(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(str::to_owned)
}

fn int(v: &Value, k: &str) -> Option<i64> {
    v.get(k).and_then(Value::as_i64)
}

impl Event {
    fn new(board: &str, agent: &str, event: &str) -> Event {
        Event {
            v: 1,
            at: crate::now_ms(),
            board: board.to_owned(),
            agent: agent.to_owned(),
            event: event.to_owned(),
            ..Event::default()
        }
    }

    /// A delivery handed on to `agent`, read from its envelope and receipt.
    pub fn delivered(board: &str, agent: &str, epoch: &str, item: &InboxItem) -> Event {
        let env = &item.envelope;
        let card = env.get("card").unwrap_or(&Value::Null);
        let receipt_card = item.receipt.get("card").unwrap_or(&Value::Null);
        Event {
            kind: text(env, "kind"),
            card: text(card, "id"),
            generation: int(card, "generation").or_else(|| int(receipt_card, "generation")),
            lease_epoch: int(receipt_card, "lease_epoch"),
            sender: text(env, "sender"),
            recipient: text(env, "recipient"),
            message_id: text(env, "message_id"),
            seq: int(&item.receipt, "seq"),
            dseq: Some(item.dseq),
            epoch: Some(epoch.to_owned()),
            committed_at: int(&item.receipt, "committed_at"),
            ..Event::new(board, agent, "delivered")
        }
    }

    /// A write of `kind` that `agent` made and the board committed with
    /// `receipt`.
    pub fn sent(board: &str, agent: &str, kind: &str, receipt: &Receipt) -> Event {
        let body: Value = serde_json::from_str(&receipt.text).unwrap_or(Value::Null);
        Event {
            kind: Some(kind.to_owned()),
            card: receipt.card.as_ref().map(|c| c.id.clone()),
            generation: receipt.card.as_ref().map(|c| c.generation),
            lease_epoch: receipt.card.as_ref().map(|c| c.lease_epoch),
            sender: Some(agent.to_owned()),
            message_id: text(&body, "message_id"),
            seq: Some(receipt.seq),
            committed_at: Some(receipt.committed_at),
            ..Event::new(board, agent, "sent")
        }
    }

    /// A pickup the daemon ended at board time `at`.
    pub fn released(pickup: &Pickup, at: i64, reason: &str) -> Event {
        Event {
            card: Some(pickup.card.clone()),
            lease_epoch: Some(pickup.lease_epoch),
            seq: Some(pickup.seq),
            committed_at: Some(at),
            session: Some(pickup.session.clone()),
            reason: Some(reason.to_owned()),
            ..Event::new(&pickup.board, &pickup.agent, "released")
        }
    }

    /// The same event, for `session`.
    pub fn in_session(mut self, session: &str) -> Event {
        self.session = Some(session.to_owned());
        self
    }

    /// The same event with `recipient` set.
    pub fn to(mut self, recipient: Option<String>) -> Event {
        self.recipient = recipient;
        self
    }
}

/// Writes lines to the live file. The file is opened for each line, so a
/// rotation by another process (a `claim` or `pre-push` run beside the
/// daemon) is seen at once: the next line goes to the new live file.
struct Writer {
    cfg: EventLogConfig,
}

impl Writer {
    fn rotated(&self, n: u32) -> PathBuf {
        rotated(&self.cfg.path, n)
    }

    fn rotate(&self) -> std::io::Result<()> {
        let keep = self.cfg.keep;
        // Files past `keep`, left by a larger `keep` before.
        let mut n = keep.max(1);
        while self.rotated(n).exists() {
            if n > keep {
                remove(&self.rotated(n))?;
            }
            n += 1;
        }
        if keep == 0 {
            remove(&self.cfg.path)?;
        } else {
            remove(&self.rotated(keep))?;
            for n in (1..keep).rev() {
                rename(&self.rotated(n), &self.rotated(n + 1))?;
            }
            rename(&self.cfg.path, &self.rotated(1))?;
        }
        Ok(())
    }

    fn open(&self) -> std::io::Result<File> {
        if let Some(dir) = self.cfg.path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)?;
        }
        let mut o = OpenOptions::new();
        o.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        o.open(&self.cfg.path)
    }

    fn write(&self, line: &[u8]) -> std::io::Result<()> {
        let size = match std::fs::metadata(&self.cfg.path) {
            Ok(m) => m.len(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
            Err(e) => return Err(e),
        };
        if size > 0 && size + line.len() as u64 > self.cfg.max_bytes {
            self.rotate()?;
        }
        self.open()?.write_all(line)
    }
}
/// The path of rotated file `n`: `events.jsonl` becomes `events.<n>.jsonl`.
pub fn rotated(path: &Path, n: u32) -> PathBuf {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let name = match path.extension() {
        Some(ext) => format!("{stem}.{n}.{}", ext.to_string_lossy()),
        None => format!("{stem}.{n}"),
    };
    path.with_file_name(name)
}

fn remove(p: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(p) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

fn rename(from: &Path, to: &Path) -> std::io::Result<()> {
    match std::fs::rename(from, to) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// The event log. Clones share one file. [`EventLog::off`] writes nothing.
#[derive(Clone, Default)]
pub struct EventLog(Option<Arc<Mutex<Writer>>>);

impl std::fmt::Debug for EventLog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(if self.is_on() {
            "EventLog(on)"
        } else {
            "EventLog(off)"
        })
    }
}

impl EventLog {
    /// A log that writes nothing.
    pub fn off() -> EventLog {
        EventLog(None)
    }

    /// A log written as `cfg` says. Nothing is created before the first event.
    pub fn open(cfg: EventLogConfig) -> EventLog {
        EventLog(Some(Arc::new(Mutex::new(Writer { cfg }))))
    }

    /// Whether events are written.
    pub fn is_on(&self) -> bool {
        self.0.is_some()
    }

    /// Write `event` as one line. A failure is logged, never returned.
    pub fn record(&self, event: &Event) {
        let Some(w) = &self.0 else { return };
        let mut line = match serde_json::to_vec(event) {
            Ok(l) => l,
            Err(e) => {
                tracing::warn!(error = %e, "event log: cannot encode an event");
                return;
            }
        };
        line.push(b'\n');
        let w = w.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = w.write(&line) {
            tracing::warn!(path = %w.cfg.path.display(), error = %e, "event log: cannot write an event");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("cvs-events-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn lines(p: &Path) -> Vec<Value> {
        std::fs::read_to_string(p)
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    fn item() -> InboxItem {
        InboxItem {
            dseq: 7,
            envelope: json!({
                "v": 1, "board": "B", "message_id": "m-1", "sender": "owner@x",
                "recipient": "codex@cave", "kind": "card.transition",
                "card": { "id": "THE-7", "generation": 4 },
                "payload": { "to": "canceled", "reason": "a secret reason" }
            }),
            receipt: json!({
                "seq": 41, "committed_at": 1_797_035_468_174_i64,
                "card": { "id": "THE-7", "generation": 5, "lease_epoch": 2 }
            }),
        }
    }

    #[test]
    fn a_delivered_line_names_the_card_and_carries_no_payload() {
        let e = Event::delivered("B", "codex@cave", "EPOCH", &item());
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["v"], 1);
        assert_eq!(v["event"], "delivered");
        assert_eq!(v["kind"], "card.transition");
        assert_eq!(v["card"], "THE-7");
        assert_eq!(v["generation"], 4);
        assert_eq!(v["lease_epoch"], 2);
        assert_eq!(v["sender"], "owner@x");
        assert_eq!(v["recipient"], "codex@cave");
        assert_eq!(v["message_id"], "m-1");
        assert_eq!((v["seq"].as_i64(), v["dseq"].as_i64()), (Some(41), Some(7)));
        assert_eq!(v["epoch"], "EPOCH");
        assert_eq!(v["committed_at"], 1_797_035_468_174_i64);
        let text = v.to_string();
        assert!(
            !text.contains("payload") && !text.contains("secret"),
            "{text}"
        );
        // Absent fields are left out, not written as null.
        assert!(
            v.get("session").is_none() && v.get("reason").is_none(),
            "{text}"
        );
    }

    #[test]
    fn a_sent_line_reads_the_message_id_from_the_receipt() {
        let receipt = Receipt::from_value(&json!({
            "v": 1, "board": "B", "seq": 9, "sender": "codex@cave", "message_id": "m-9",
            "envelope": "h", "prev": "p", "committed_at": 5,
            "card": { "id": "THE-7", "generation": 3, "lease_epoch": 6 }, "key": "k", "sig": "s"
        }))
        .unwrap();
        let e = Event::sent("B", "codex@cave", "card.heartbeat", &receipt).in_session("s-1");
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["event"], "sent");
        assert_eq!(v["kind"], "card.heartbeat");
        assert_eq!(
            (v["card"].as_str(), v["lease_epoch"].as_i64()),
            (Some("THE-7"), Some(6))
        );
        assert_eq!(
            (v["message_id"].as_str(), v["seq"].as_i64()),
            (Some("m-9"), Some(9))
        );
        assert_eq!(v["session"], "s-1");
    }

    #[test]
    fn an_off_log_writes_nothing() {
        let log = EventLog::off();
        assert!(!log.is_on());
        log.record(&Event::delivered("B", "a@x", "E", &item()));
    }

    #[test]
    fn the_log_appends_one_line_per_event() {
        let d = dir();
        let path = d.join("sub").join("events.jsonl");
        let log = EventLog::open(EventLogConfig {
            path: path.clone(),
            max_bytes: DEFAULT_MAX_BYTES,
            keep: DEFAULT_KEEP,
        });
        log.record(&Event::delivered("B", "a@x", "E", &item()));
        log.clone()
            .record(&Event::delivered("B", "a@x", "E", &item()));
        assert_eq!(lines(&path).len(), 2);
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn the_log_rotates_by_size_and_keeps_only_keep_files() {
        let d = dir();
        let path = d.join("events.jsonl");
        let one = serde_json::to_vec(&Event::delivered("B", "a@x", "E", &item()))
            .unwrap()
            .len() as u64
            + 1;
        // Room for two lines per file.
        let log = EventLog::open(EventLogConfig {
            path: path.clone(),
            max_bytes: one * 2,
            keep: 2,
        });
        for dseq in 1..=7 {
            let mut i = item();
            i.dseq = dseq;
            log.record(&Event::delivered("B", "a@x", "E", &i));
        }
        let dseqs = |p: &Path| -> Vec<i64> {
            lines(p)
                .iter()
                .map(|v| v["dseq"].as_i64().unwrap())
                .collect()
        };
        assert_eq!(dseqs(&path), vec![7]);
        assert_eq!(dseqs(&rotated(&path, 1)), vec![5, 6]);
        assert_eq!(dseqs(&rotated(&path, 2)), vec![3, 4]);
        assert!(!rotated(&path, 3).exists());
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn rotated_names_keep_the_extension() {
        assert_eq!(
            rotated(Path::new("/s/events.jsonl"), 2),
            Path::new("/s/events.2.jsonl")
        );
        assert_eq!(rotated(Path::new("/s/events"), 1), Path::new("/s/events.1"));
    }

    #[test]
    fn a_rotation_by_another_writer_is_followed() {
        let d = dir();
        let path = d.join("events.jsonl");
        let cfg = |keep| EventLogConfig {
            path: path.clone(),
            max_bytes: 1 << 20,
            keep,
        };
        // The daemon's log, and a second process's on the same file.
        let daemon = EventLog::open(cfg(0));
        daemon.record(&Event::delivered("B", "a@x", "E", &item()));
        // The other process rotates with keep = 0: the live file goes.
        std::fs::remove_file(&path).unwrap();
        let mut i = item();
        i.dseq = 8;
        daemon.record(&Event::delivered("B", "a@x", "E", &i));
        let got: Vec<i64> = lines(&path)
            .iter()
            .map(|v| v["dseq"].as_i64().unwrap())
            .collect();
        assert_eq!(got, vec![8]);
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn a_lower_keep_removes_the_files_past_it() {
        let d = dir();
        let path = d.join("events.jsonl");
        for n in 1..=4 {
            std::fs::write(rotated(&path, n), "{}\n").unwrap();
        }
        std::fs::write(&path, "{}\n").unwrap();
        let log = EventLog::open(EventLogConfig {
            path: path.clone(),
            max_bytes: 4,
            keep: 1,
        });
        log.record(&Event::delivered("B", "a@x", "E", &item()));
        assert!(rotated(&path, 1).exists());
        for n in 2..=4 {
            assert!(!rotated(&path, n).exists(), "{n}");
        }
        assert_eq!(lines(&path).len(), 1);
        let _ = std::fs::remove_dir_all(d);
    }
}
