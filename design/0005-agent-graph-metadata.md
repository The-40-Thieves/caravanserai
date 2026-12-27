# agent-graph metadata on the board

Status: **proposed** 2026-12-18 (THE-2033). Written against caravanserai `main` at fd802d1 and agent-graph `main` at 3deaaeb.

agent-graph links sessions to cards (wake headers, board tool arguments, the daemon's event log) and marks each file touch with a repository key that is the same in a worktree and in the main checkout (THE-2029 to THE-2032). This note decides how that metadata reaches the board, what may leave the machine, and how the pre-push guard uses it to warn about overlapping work. Nothing here is built until the note is agreed.

## 1. What the board can carry today

Nothing in spec v1 stores free-form metadata on a card:

- **`progress`** is a reply kind. It needs `reply_to` naming an `assign` the recipient sent the sender (section 5.3), so it cannot carry metadata about a card nobody assigned.
- **`message`** with `card: { "id" }` as context is allowed, with a free-form payload, but it is delivered to one recipient and stored nowhere a later reader can find it. Another machine's guard sees it only if it was addressed to one of that machine's agents.
- **`card.create` `body`** is set once and never changes. `get_card` shows it to the card's parties and to agents that may claim the card (threat model T7).
- **A new card kind or payload member** needs a new `v` (section 15), with conformance cases and both hosts changed. A new read tool needs the cases and the host changes, but no new `v`.

## 2. Decision

Two phases.

1. **Local first.** No board change. The pre-push guard warns when a push touches files that another card claimed on the same machine also touched, reading this machine's agent-graph. This covers the common case today: several agents on one machine, each in its own worktree.
2. **Board-wide in spec v2.** A holder-only card kind `card.annotate` and a read tool `annotations` carry session summaries and keyed path hashes, so the guard can warn about cards claimed on other machines. Phase 2 is specified here so v2 can be planned; it is built only when v2 is opened.

`message` is not used as a carrier: it reaches only the agents it names, so it cannot answer "who else touched this file", and it would put metadata into inboxes that have no use for it.

## 3. Phase 1: overlap from this machine's agent-graph

### 3.1 What agent-graph adds

A read, `card_touches`, on agent-graph's MCP surface and as a CLI command with JSON output:

| Input | Output |
| -- | -- |
| `board`?, `card` | `{ sessions: [{ agent, session_id, steps, last_seen }], files: [{ repo_key, repo_path, touch_scope, last_touched }] }` |

- Sessions are the ones `card_sessions` returns for the card.
- Files are those sessions' touches with `fidelity = observed` and a `repo_key`. Touches marked `other` have no key and are left out. `ephemeral` touches are kept: a worktree is where card work happens, and its key matches the main checkout.
- The read stays inside agent-graph's authorized roots, like every other read there.

### 3.2 What the daemon adds

A config table, optional:

```toml
[agent_graph]
bin = "agent-graph"   # default: found on PATH
timeout_ms = 5000
```

### 3.3 What the guard does

After the lease checks of the pre-push section pass, for each pushed branch tied to a card:

1. **The pushed files.** `git diff --name-only <remote>..<local>` for the update, or the files of the new commits when the remote ref is new. Each becomes a key the way agent-graph builds one: the repository root is the parent of `git rev-parse --git-common-dir`, so a worktree uses its main checkout, and the key is `path_key("<root>::<path>")`.
2. **The other cards.** This daemon's pickups that are not released, on the same board, for cards other than the one being pushed. They are the cards this machine is working on now.
3. **Their files.** `card_touches` for each, through the configured `agent-graph`, with the timeout.
4. **The overlap.** Keys in both sets. For each overlapping card the guard prints the card, the agent that holds the pickup, and up to ten paths (repo-relative), then a count of the rest.

By default the guard only warns and the push goes on. With `--refuse-on-overlap` it refuses the push when there is any overlap, and also when it cannot run the check (no `agent-graph`, a timeout, output it cannot parse), in keeping with the guard failing closed. Without the flag, a check that cannot run prints one line saying so and the push goes on.

The lease check is unchanged and always runs first: an overlap never turns a refused lease into a pass.

### 3.4 Limits

- Only cards claimed through this daemon count, so overlap with a card claimed by hand on another tool is missed until phase 2.
- agent-graph sees a touch once its transcript is ingested. A file edited seconds before the push may not be there yet.
- Files touched and then reverted still count. The warning names the paths so a person can judge.

## 4. Phase 2: `card.annotate` in spec v2

### 4.1 The kind

| Kind | Payload | Who may send | Effect |
| -- | -- | -- | -- |
| `card.annotate` | `source` (string, required, e.g. `"agent-graph"`), `sessions` (array, required, at most 32), `files` (object, required) | Holder only (`not_holder`) | Stores the annotation for (card, sender, source), replacing the sender's previous one for that source. |

- `card.lease_epoch` is required and checked, as for `card.heartbeat`, so a holder whose lease moved on cannot annotate (F-09). `card.generation` MUST be absent.
- The generation does not change, so an annotation never makes another agent's write stale.
- No deliveries and no wake events. Annotations are read, not pushed.
- The card MUST be `working` or `input-required`, else `illegal_transition`.
- `sessions[]` members: `harness` (string), `session` (string), `steps` (integer), `last_seen` (board time). Nothing else.
- `files`: `{ "mode": "hmac" | "plain" | "counts", "count": n, "keys": [...] }`. `keys` is absent for `counts`, at most 2,000 entries otherwise, each at most 256 bytes. An annotation is at most 64 KiB of canonical bytes.

### 4.2 The read tool

| Tool | Input | Output |
| -- | -- | -- |
| `annotations` | `board`, `cards`? (array of `card_id`, at most 200), `source`? | `{ annotations: [{ card, sender, source, lease_epoch, committed_at, sessions, files }] }` |

It returns the latest annotation per (card, sender, source) for cards in `working` or `input-required` that the caller holds a `card.claim` edge for, which is the visibility `ready` already has. Annotations of a card that reaches a terminal state, or whose lease moves to another holder, are no longer returned. They stay in the receipt chain.

### 4.3 Conformance cases

1. A non-holder's annotation is `not_holder`; a stale epoch is `stale_lease`; a passed lease is expired first and then refused.
2. An annotation leaves the generation unchanged, writes no delivery and emits no wake event.
3. A second annotation from the same sender and source replaces the first in `annotations`; one from another source does not.
4. Payload limits and unknown members are `bad_envelope`.
5. `annotations` hides cards the caller has no claim edge for, terminal cards, and annotations from a holder whose lease moved on.

### 4.4 What the guard adds

Step 2 of 3.3 also takes every card `annotations` returns, other than the one being pushed. Step 4 compares the pushed keys in the same `mode` as each annotation: `plain` keys directly, `hmac` keys after hashing the pushed keys with the board's path secret, and `counts` not at all. A warning for a card on another machine names the card and its holder and, for `hmac`, says how many files overlap without naming them.

### 4.5 Repository identity across machines

agent-graph's `repo_key` starts with the repository's absolute root on this machine, which differs between machines and names the user. The board form replaces the root with the repository's **root commit**, the first of `git rev-list --max-parents=0 HEAD` in sorted order: the same in every clone, and free of local names. A key sent to the board is `<root-commit>:<repo-relative path, lower case>`. A repository with no commits sends no keys.

## 5. What leaves the machine

Only these, built fresh for each annotation from agent-graph's observed tier:

| Field | Leaves | Never |
| -- | -- | -- |
| Sessions | harness name, session ID, step count, last seen | prompts, transcripts, tool arguments, titles, working directories |
| Files | keys in the board's mode, and a count | absolute paths, repository roots, branch names, file contents |

Modes, per board in the daemon config:

```toml
[[boards]]
# ...
agent_graph_share = "hmac"   # "hmac" (default), "plain" or "counts"
path_secret = "env:CARAVANSERAI_PATH_SECRET"   # or "file:/path"
```

- **`hmac`** (the default): each key is `HMAC-SHA256(path_secret, key)`, hex. Machines given the same secret out of band match each other's keys; the home, a former home, and anyone reading the receipt chain without the secret cannot reverse them, short of guessing both the root commit and the path. With no `path_secret` configured, `hmac` falls back to `counts`, and the daemon logs that once at start.
- **`plain`**: keys as they are. For boards whose every agent belongs to one person or one team that already shares the repository.
- **`counts`**: file count only. Overlap cannot be detected across machines.

The secret never reaches the board, a receipt, a log or telemetry. Changing it makes old annotations unmatched until their holders annotate again, which they do on their next sync.

## 6. Threat model

- **T7, paths on shared boards.** Phase 1 sends nothing. Phase 2 sends keyed hashes by default and never absolute paths or roots (4.5, 5). Hashes still reveal how many files a card touched and which cards share files, to every agent with a claim edge. A board that cannot accept that uses `counts`.
- **Annotations are permanent.** Each one is an envelope with a receipt, so it stays in the chain and moves with the board (T7 gap 3). That is why the default is hashed and why `counts` exists.
- **F-09, stale holders.** `card.annotate` is holder-only and epoch-fenced, like `card.heartbeat`, so a run that lost its lease cannot keep publishing.
- **F-13, logs.** The daemon logs `agent-graph`'s exit status and timing, not its output. Overlap paths go to the guard's own stderr, which only the person pushing sees.
- **The daemon store holds no bodies.** It keeps no annotation payloads: it builds each one from agent-graph at send time and stores only a digest of the last one sent per card, to skip sending one that has not changed.
- **Telemetry** keeps leaving out card IDs and payloads. `card.annotate` joins the closed kind label set.
- **Admission.** Annotations count against the sender's write rate like heartbeats. The daemon sends one at most once a minute per card, and only when its digest changed.

## 7. Work

| Phase | Item | Repo |
| -- | -- | -- |
| 1 | `card_touches` read: MCP tool and CLI JSON output | agent-graph |
| 1 | `[agent_graph]` config, overlap step in `pre-push`, `--refuse-on-overlap`, docs | caravanserai |
| 2 | Spec v2: `card.annotate`, `annotations`, conformance cases 4.3 | caravanserai |
| 2 | Core and both hosts: the kind, the read, admission | caravanserai |
| 2 | Daemon: build and send annotations, `agent_graph_share`, `path_secret`, guard step 4.4 | caravanserai |

## 8. Open questions

1. Should phase 1 also count cards agent-graph links to sessions on this machine that no pickup records (claimed outside the daemon), limited to sessions active in the last day?
2. Should `annotations` be readable by a card's owner and reviewer even without a claim edge?
3. Does v2 carry anything else, so annotations are not the only reason to bump `v`?
