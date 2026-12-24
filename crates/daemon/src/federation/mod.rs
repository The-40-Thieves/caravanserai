//! Federation over iroh (spec/v1.md section 12.5, THE-1929).
//!
//! Every machine's daemon has a machine key ([`machine_key`]): an Ed25519
//! key generated on first run that never leaves the machine. Its `key_id`
//! is the machine's iroh endpoint ID, and it signs every frame the daemon
//! sends.
//!
//! * [`transport`]: the iroh endpoint. A request is one bidirectional QUIC
//!   stream: the signed frame out, the signed reply back. A wake event is
//!   one unidirectional stream with no reply. Checks 1 to 6 run on every
//!   frame received, and check 8 on every reply.
//! * [`handshakes`] and [`admit`]: which connections and frames are taken at
//!   all.
//! * [`home`]: the home side. A frame for a board this machine's Bun host
//!   serves goes to the host's loopback federation endpoint, which runs
//!   peer policy and the board half of check 7. The host's wake events go
//!   out as `event` frames to the machines reading that agent's inbox.
//! * [`client`]: the other side. A [`crate::api::BoardApi`] for a board
//!   whose home is `iroh:<key_id>`: reads become `query` frames, writes
//!   become `forward` frames.

pub mod admit;
pub mod client;
pub mod handshakes;
pub mod home;
pub mod link;
pub mod mcp;
pub mod outbox;
pub mod rate;
pub mod readers;
pub mod transport;

use std::fs::File;
use std::path::Path;

use caravanserai_core::federation::MachineKey;
use caravanserai_core::jcs;
use caravanserai_core::{b64url, b64url_decode};

/// The ALPN every caravanserai connection uses.
pub const ALPN: &[u8] = b"caravanserai/1";

/// This machine's key: the seed both the frame signer and the iroh
/// endpoint are made from.
pub struct Machine {
    seed: [u8; 32],
    key: MachineKey,
}

impl Machine {
    pub fn from_seed(seed: [u8; 32]) -> Self {
        Machine {
            key: MachineKey::from_seed(&seed),
            seed,
        }
    }

    /// `ed25519:` + base64url of the public key: the machine's iroh
    /// endpoint ID, as peer policy names it.
    pub fn key_id(&self) -> &str {
        self.key.key_id()
    }

    pub fn signer(&self) -> &MachineKey {
        &self.key
    }

    /// The same key as an iroh secret key.
    pub fn iroh_secret(&self) -> iroh::SecretKey {
        iroh::SecretKey::from_bytes(&self.seed)
    }
}

impl std::fmt::Debug for Machine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Machine")
            .field("key_id", &self.key_id())
            .finish_non_exhaustive()
    }
}

/// Read the machine key in `path`, or create it: 32 random bytes as 64 hex
/// digits, in a file only the owner can read (on Unix; the daemon's state
/// directory is already private). An existing key is never replaced, and is
/// made private too: [`read_private`].
///
/// A new key is written whole to a private file beside `path`, then linked
/// into place. The link fails if a key appeared meanwhile (another daemon
/// starting at the same moment), and then that key is read instead. So
/// `path` never holds a partial key, and a failed write leaves nothing behind.
/// Where the file system keeps no modes, no key is made.
pub fn machine_key(path: &Path) -> Result<Machine, String> {
    machine_key_with(path, make_private)
}

/// [`machine_key`], with the step that makes a new file private.
fn machine_key_with(
    path: &Path,
    private: fn(&Path, &File) -> std::io::Result<()>,
) -> Result<Machine, String> {
    use std::io::Write;
    let shown = path.display();
    if let Some(machine) = read_machine_key(path)? {
        return Ok(machine);
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "machine.key".into());
    let temp = path.with_file_name(format!(".{name}.{}.tmp", ulid::Ulid::new()));
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|e| format!("machine key: no randomness: {e}"))?;
    let text: String = seed.iter().map(|b| format!("{b:02x}")).collect();
    let mut open = std::fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let written = open.open(&temp).and_then(|mut file| {
        // Some file systems keep no modes: look before the key is in it.
        private(&temp, &file)?;
        file.write_all(format!("{text}\n").as_bytes())?;
        file.sync_all()
    });
    let linked = written.and_then(|()| std::fs::hard_link(&temp, path));
    let _ = std::fs::remove_file(&temp);
    match linked {
        Ok(()) => Ok(Machine::from_seed(seed)),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => read_machine_key(path)?
            .ok_or_else(|| format!("the machine key {shown} disappeared while it was read")),
        Err(e) => Err(format!("cannot write the machine key {shown}: {e}")),
    }
}

/// The key in `path`, `None` when there is no file.
fn read_machine_key(path: &Path) -> Result<Option<Machine>, String> {
    let shown = path.display();
    let text = match read_private(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot read the machine key {shown}: {e}")),
    };
    let text = text.trim();
    let bad = || format!("the machine key {shown} is not 64 hex digits");
    if text.len() != 64 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(bad());
    }
    let mut seed = [0u8; 32];
    for (i, byte) in seed.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[2 * i..2 * i + 2], 16).map_err(|_| bad())?;
    }
    Ok(Some(Machine::from_seed(seed)))
}

/// Read a file that holds a key. On Unix no other user may use it: one that
/// is open to others is given mode `0600` when the daemon owns it, and
/// refused otherwise.
fn read_private(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = File::open(path)?;
    make_private(path, &file)?;
    let mut text = String::new();
    file.read_to_string(&mut text)?;
    Ok(text)
}

/// On Windows the directory's ACL decides.
#[cfg(not(unix))]
fn make_private(_: &Path, _: &File) -> std::io::Result<()> {
    Ok(())
}

/// Give `file`, open at `path`, mode `0600` if other users can use it.
#[cfg(unix)]
fn make_private(path: &Path, file: &File) -> std::io::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let open_to_others = || file.metadata().map(|m| m.mode() & 0o077 != 0);
    if !open_to_others()? {
        return Ok(());
    }
    let meta = file.metadata()?;
    let mode = meta.mode() & 0o777;
    let refused = |why: String| {
        std::io::Error::other(format!(
            "other users can use it (mode {mode:o}) and it cannot be made private: {why}; give the daemon's user a copy with mode 600"
        ))
    };
    if meta.uid() != nix::unistd::geteuid().as_raw() {
        return Err(refused("another user owns it".into()));
    }
    file.set_permissions(std::fs::Permissions::from_mode(0o600))
        .map_err(|e| refused(e.to_string()))?;
    if open_to_others()? {
        return Err(refused("the file system keeps no modes".into()));
    }
    tracing::warn!(file = %path.display(), mode = %format!("{mode:o}"), "a key file was open to other users; it has mode 600 now. If someone else may have read it, make a new key");
    Ok(())
}

/// The `key_id` of an iroh endpoint.
pub fn key_id_of(id: &iroh::PublicKey) -> String {
    format!("ed25519:{}", b64url(id.as_bytes()))
}

/// The iroh endpoint a `key_id` names, if it is one.
pub fn endpoint_of(key_id: &str) -> Option<iroh::PublicKey> {
    let bytes: [u8; 32] = key_id
        .strip_prefix("ed25519:")
        .and_then(b64url_decode)
        .and_then(|b| b.try_into().ok())?;
    let id = iroh::PublicKey::from_bytes(&bytes).ok()?;
    // Only the canonical spelling names it.
    (key_id_of(&id) == key_id).then_some(id)
}

/// The machine an `iroh:<key_id>` home locator names.
pub fn iroh_home(locator: &str) -> Option<&str> {
    locator
        .strip_prefix("iroh:")
        .filter(|k| endpoint_of(k).is_some())
}

/// A core JSON value as serde_json: the same members with the same names,
/// whatever they are, which parsing its text again would not give
/// ([`crate::json`]). `None` when it holds a number that is not finite.
pub fn to_json(v: &jcs::Value) -> Option<serde_json::Value> {
    use serde_json::{Number, Value};
    Some(match v {
        jcs::Value::Null => Value::Null,
        jcs::Value::Bool(b) => Value::Bool(*b),
        jcs::Value::Number(x) if x.fract() == 0.0 && x.abs() <= jcs::MAX_SAFE_INTEGER => {
            Value::from(*x as i64)
        }
        jcs::Value::Number(x) => Value::Number(Number::from_f64(*x)?),
        jcs::Value::String(s) => Value::String(s.clone()),
        jcs::Value::Array(items) => Value::Array(items.iter().map(to_json).collect::<Option<_>>()?),
        jcs::Value::Object(members) => Value::Object(
            members
                .iter()
                .map(|(k, v)| Some((k.clone(), to_json(v)?)))
                .collect::<Option<_>>()?,
        ),
    })
}

/// A serde_json value as a core JSON value. `None` for anything outside
/// plain JSON. Nesting is allowed to the frame depth, not the envelope
/// depth: a reply body wraps a stored envelope a few levels deeper (an
/// `inbox` answer holds envelopes at depth 32 inside `{re, result: {items:
/// [{envelope}]}}`), and the frame check allows exactly that.
pub fn from_json(v: &serde_json::Value) -> Option<jcs::Value> {
    jcs::parse_plain_within(
        serde_json::to_string(v).ok()?.as_bytes(),
        caravanserai_core::federation::FRAME_DEPTH,
    )
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reply_keeps_a_full_depth_envelope() {
        // An envelope at the envelope depth limit, inside an inbox answer.
        let mut envelope = serde_json::json!(1);
        for _ in 1..jcs::MAX_DEPTH {
            envelope = serde_json::json!([envelope]);
        }
        let reply = serde_json::json!({"re": "x", "result": {"items": [{"envelope": envelope}]}});
        let value = from_json(&reply).expect("within the frame depth");
        assert_eq!(to_json(&value).unwrap(), reply);
        // Past the frame depth it is still refused.
        let mut deep = reply;
        for _ in 0..caravanserai_core::federation::FRAME_DEPTH {
            deep = serde_json::json!([deep]);
        }
        assert!(from_json(&deep).is_none());
    }

    #[test]
    fn daemons_starting_together_get_one_whole_key() {
        let dir = std::env::temp_dir().join(format!("cv-machine-race-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("machine.key");
        for _ in 0..20 {
            let _ = std::fs::remove_file(&path);
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
            let ids: Vec<Result<String, String>> = (0..8)
                .map(|_| {
                    let (path, barrier) = (path.clone(), barrier.clone());
                    std::thread::spawn(move || {
                        barrier.wait();
                        machine_key(&path).map(|m| m.key_id().to_owned())
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect();
            let first = ids[0].clone().unwrap();
            assert!(
                ids.iter().all(|id| id.as_deref() == Ok(first.as_str())),
                "{ids:?}"
            );
        }
        // No temporary files are left beside the key.
        let names: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, ["machine.key"]);
    }

    #[test]
    fn the_machine_key_is_made_once_and_kept() {
        let dir = std::env::temp_dir().join(format!("cv-machine-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("machine.key");
        let a = machine_key(&path).unwrap();
        let b = machine_key(&path).unwrap();
        assert_eq!(a.key_id(), b.key_id());
        // The frame key and the iroh endpoint are one key.
        assert_eq!(key_id_of(&a.iroh_secret().public()), a.key_id());
        assert_eq!(endpoint_of(a.key_id()), Some(a.iroh_secret().public()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::write(&path, "not a key").unwrap();
        assert!(machine_key(&path).unwrap_err().contains("64 hex digits"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_machine_key_other_users_can_read_is_made_private_or_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("cv-machine-open-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("machine.key");
        let made = machine_key(&path).unwrap();
        let mode = || std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        for open in [0o644, 0o640, 0o622] {
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(open)).unwrap();
            assert_eq!(machine_key(&path).unwrap().key_id(), made.key_id());
            assert_eq!(mode(), 0o600);
        }
        // One that is private already stays as it is.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o400)).unwrap();
        machine_key(&path).unwrap();
        assert_eq!(mode(), 0o400);
        std::fs::remove_dir_all(&dir).unwrap();
        // Another user's file cannot be made private.
        if !nix::unistd::geteuid().is_root() {
            let e = machine_key(Path::new("/etc/passwd")).unwrap_err();
            assert!(e.contains("another user owns it"), "{e}");
        }
    }

    #[test]
    fn no_machine_key_is_made_where_it_cannot_be_kept_private() {
        let dir = std::env::temp_dir().join(format!("cv-machine-modes-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("machine.key");
        // The first start says so, and so does the next.
        for _ in 0..2 {
            let e = machine_key_with(&path, |_, file| {
                // No key is in it yet.
                assert_eq!(file.metadata()?.len(), 0);
                Err(std::io::Error::other("the file system keeps no modes"))
            })
            .unwrap_err();
            assert!(e.contains("the file system keeps no modes"), "{e}");
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        }
        machine_key(&path).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn locators_and_key_ids_round_trip() {
        let m = Machine::from_seed([9; 32]);
        let home = format!("iroh:{}", m.key_id());
        assert_eq!(iroh_home(&home), Some(m.key_id()));
        assert_eq!(iroh_home("iroh:ed25519:nope"), None);
        assert_eq!(iroh_home("https://a.example/boards/x"), None);
        let v = serde_json::json!({"b": [1, "x"], "a": null});
        assert_eq!(to_json(&from_json(&v).unwrap()), Some(v));
    }
}
