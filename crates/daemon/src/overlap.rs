//! Overlapping work at push time (design/0005 section 3).
//!
//! After the pre-push guard has confirmed every lease in a push
//! ([`crate::guard`]), it looks for files the push changes that another
//! card is also working on. The other cards are the ones this daemon
//! claimed on the same boards and has not released. Their files come from
//! this machine's agent-graph (`agent-graph card-touches`), as repo keys: the
//! repository root and the file's path in it, lower-cased, the same for a
//! worktree and its main checkout. The guard builds keys for the pushed
//! files the same way and compares.
//!
//! Only this machine's claims count, and agent-graph sees a touch once its
//! transcript is ingested, so the check can miss work. It warns by default;
//! the guard refuses on an overlap, or on a check that could not run, only
//! when asked to.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::Path;
use std::process::Stdio;
use std::time::Instant;

use serde_json::Value;

use crate::config::AgentGraphConfig;
use crate::guard::{Binding, Update};
use crate::store::{Pickup, Store};

/// The most paths named for one overlapping card; the rest are counted.
pub const MAX_PATHS: usize = 10;

/// The key agent-graph gives a file at `rel` in the repository at `root`:
/// `<root>::<rel>`, `/`-separated, with no trailing `/` on the root, lower
/// case.
pub fn repo_key(root: &str, rel: &str) -> String {
    let mut root = root.replace('\\', "/");
    while root.contains("//") {
        root = root.replace("//", "/");
    }
    let root = root.trim_end_matches('/');
    let rel = rel.replace('\\', "/");
    format!("{root}::{rel}").to_lowercase()
}

/// The cards this daemon holds on the boards of `pushed`, other than the
/// pushed cards themselves: for each card, its newest pickup, when that
/// pickup has not been released.
pub fn other_held(store: &Store, pushed: &[Binding]) -> Result<Vec<Pickup>, String> {
    let boards: BTreeSet<&str> = pushed.iter().map(|b| b.board.as_str()).collect();
    let mut out = Vec::new();
    for board in boards {
        let mut newest: BTreeMap<String, Pickup> = BTreeMap::new();
        for p in store.pickups_for_board(board).map_err(|e| e.to_string())? {
            if newest.get(&p.card).is_none_or(|n| n.seq < p.seq) {
                newest.insert(p.card.clone(), p);
            }
        }
        out.extend(newest.into_values().filter(|p| {
            p.released_at.is_none()
                && !pushed
                    .iter()
                    .any(|b| b.board == p.board && b.card == p.card)
        }));
    }
    Ok(out)
}

/// A file another card touched, as agent-graph reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TouchedFile {
    pub repo_key: String,
    pub repo_path: Option<String>,
}

/// Read `agent-graph card-touches` output. Anything but a full, successful
/// answer is an error: a refusal, a cut list (`meta.truncated`), or output
/// that is not the tool's.
pub fn parse_touches(stdout: &str) -> Result<Vec<TouchedFile>, String> {
    let v: Value = serde_json::from_str(stdout.trim())
        .map_err(|_| "agent-graph's answer is not JSON".to_string())?;
    if v["ok"] != Value::Bool(true) {
        let kind = v["error"]["kind"].as_str().unwrap_or("unknown");
        let message = v["error"]["message"].as_str().unwrap_or("no reason given");
        return Err(format!("agent-graph refused ({kind}: {message})"));
    }
    if v["meta"]["truncated"] == Value::Bool(true) {
        return Err("agent-graph returned only part of the card's files".into());
    }
    let files = v["data"]["files"]
        .as_array()
        .ok_or("agent-graph's answer has no file list")?;
    files
        .iter()
        .map(|f| {
            let repo_key = f["repo_key"]
                .as_str()
                .ok_or("agent-graph's answer has a file with no repo_key")?;
            Ok(TouchedFile {
                repo_key: repo_key.to_owned(),
                repo_path: f["repo_path"].as_str().map(str::to_owned),
            })
        })
        .collect()
}

/// Ask agent-graph which files `card` on `board` touched. The exit status
/// and the time taken are logged; agent-graph's output is not.
pub async fn card_touches(
    cfg: &AgentGraphConfig,
    board: &str,
    card: &str,
) -> Result<Vec<TouchedFile>, String> {
    let started = Instant::now();
    let child = tokio::process::Command::new(&cfg.bin)
        .args(["card-touches", "--card", card, "--board", board])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("cannot run {}: {e}", cfg.bin))?;
    let out = match tokio::time::timeout(cfg.timeout, child.wait_with_output()).await {
        Ok(out) => out.map_err(|e| format!("cannot read {}'s answer: {e}", cfg.bin))?,
        Err(_) => {
            tracing::info!(
                board,
                card,
                timeout_ms = cfg.timeout.as_millis() as u64,
                "agent-graph card-touches timed out"
            );
            return Err(format!(
                "{} card-touches took longer than {} ms",
                cfg.bin,
                cfg.timeout.as_millis()
            ));
        }
    };
    tracing::info!(
        board,
        card,
        status = ?out.status.code(),
        elapsed_ms = started.elapsed().as_millis() as u64,
        "agent-graph card-touches"
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    if stdout.trim().is_empty() {
        return Err(format!(
            "{} card-touches gave no answer ({})",
            cfg.bin, out.status
        ));
    }
    // A refusal comes as JSON with exit status 1, so the answer is read
    // whatever the status.
    parse_touches(&stdout)
}

/// The files a push changes: each repo key with every path git gives for
/// it. Keys fold case, so `Notes.md` and `notes.md` share one key and both
/// paths are kept.
pub type PushedFiles = BTreeMap<String, BTreeSet<String>>;

/// The files a push changes. `dir` is in the repository being pushed: git
/// runs the hook there.
pub fn pushed_files(dir: &Path, updates: &[Update]) -> Result<PushedFiles, String> {
    let root = repo_root(dir)?;
    let mut files = PushedFiles::new();
    for u in updates.iter().filter(|u| !u.is_delete()) {
        for path in changed_paths(dir, u)? {
            files
                .entry(repo_key(&root, &path))
                .or_default()
                .insert(path);
        }
    }
    Ok(files)
}

/// The repository's root, as agent-graph finds it. A linked worktree, or a
/// bare repository, whose common git directory is a `.git` has the folder
/// holding that `.git`. Anything else is its own top level: a git directory
/// kept elsewhere, as a submodule's is, says nothing about where the
/// checkout is, even when it is named `.git`.
fn repo_root(dir: &Path) -> Result<String, String> {
    let out = git(
        dir,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--is-bare-repository",
            "--git-dir",
            "--git-common-dir",
        ],
    )?;
    let out = String::from_utf8_lossy(&out);
    let mut lines = out.lines();
    let (Some(bare), Some(git_dir), Some(common)) = (lines.next(), lines.next(), lines.next())
    else {
        return Err(format!(
            "cannot find the git directory from {}",
            dir.display()
        ));
    };
    let common = Path::new(common);
    if (bare == "true" || Path::new(git_dir) != common)
        && common.file_name().is_some_and(|n| n == ".git")
        && let Some(parent) = common.parent()
    {
        return Ok(parent.to_string_lossy().into_owned());
    }
    let out = git(dir, &["rev-parse", "--show-toplevel"])?;
    let top = String::from_utf8_lossy(&out).trim().to_owned();
    if top.is_empty() {
        return Err(format!(
            "cannot find the repository root from {}",
            common.display()
        ));
    }
    Ok(top)
}

/// The paths an update changes: against the remote's commit when git has
/// it, otherwise every commit not yet on any remote branch. A rename counts
/// as its old and its new path, and a merge commit as the files that differ
/// from every parent, conflict resolutions included.
fn changed_paths(dir: &Path, u: &Update) -> Result<Vec<String>, String> {
    let new_ref = u.remote_sha.bytes().all(|b| b == b'0');
    if !new_ref
        && let Ok(out) = git(
            dir,
            &[
                "-c",
                "core.quotePath=false",
                "diff",
                "--name-only",
                "--no-renames",
                "-z",
                &u.remote_sha,
                &u.local_sha,
            ],
        )
    {
        return Ok(split_names(&out));
    }
    let out = git(
        dir,
        &[
            "-c",
            "core.quotePath=false",
            "log",
            "--name-only",
            "--no-renames",
            "--diff-merges=combined",
            "-z",
            "--format=",
            &u.local_sha,
            "--not",
            "--remotes",
        ],
    )?;
    Ok(split_names(&out))
}

fn split_names(out: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(out)
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

fn git(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = std::process::Command::new("git")
        .current_dir(dir)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("cannot run git: {e}"))?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(format!(
            "git {} failed: {}",
            args.first().copied().unwrap_or(""),
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

/// Another card whose touched files the push changes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Overlap {
    pub board: String,
    pub card: String,
    pub agent: String,
    /// The pushed paths, as git gives them, sorted.
    pub paths: Vec<String>,
}

impl Overlap {
    /// One line for the person or agent pushing: the card, who holds it,
    /// and up to [`MAX_PATHS`] paths, then a count of the rest.
    pub fn describe(&self) -> String {
        let shown: Vec<&str> = self
            .paths
            .iter()
            .take(MAX_PATHS)
            .map(String::as_str)
            .collect();
        let mut line = format!(
            "card {} on board {}, held by {}, also touched {}",
            self.card,
            self.board,
            self.agent,
            shown.join(", ")
        );
        let rest = self.paths.len().saturating_sub(MAX_PATHS);
        if rest > 0 {
            line.push_str(&format!(" and {rest} more"));
        }
        line
    }
}

/// The overlap between the pushed files and one other card's.
pub fn overlap(pushed: &PushedFiles, other: &Pickup, files: &[TouchedFile]) -> Option<Overlap> {
    let paths: BTreeSet<&String> = files
        .iter()
        .filter_map(|f| pushed.get(&f.repo_key))
        .flatten()
        .collect();
    if paths.is_empty() {
        return None;
    }
    Some(Overlap {
        board: other.board.clone(),
        card: other.card.clone(),
        agent: other.agent.clone(),
        paths: paths.into_iter().cloned().collect(),
    })
}

/// What the check found.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Report {
    pub overlaps: Vec<Overlap>,
    /// Cards whose files could not be read, each with the reason.
    pub unchecked: Vec<String>,
}

/// Compare the pushed files with each other card's, read with `touches`.
pub async fn report<F, Fut>(others: &[Pickup], pushed: &PushedFiles, touches: F) -> Report
where
    F: Fn(Pickup) -> Fut,
    Fut: Future<Output = Result<Vec<TouchedFile>, String>>,
{
    let mut out = Report::default();
    if pushed.is_empty() {
        return out;
    }
    for other in others {
        match touches(other.clone()).await {
            Ok(files) => out.overlaps.extend(overlap(pushed, other, &files)),
            Err(e) => out
                .unchecked
                .push(format!("card {} on board {}: {e}", other.card, other.board)),
        }
    }
    out
}
