# Audit brief: independent security review

Status: **not planned** 2026-12-27 (THE-2003, finding F-01). No release waits for an outside audit. This brief is kept in case the project goes to market and wants one. It was last brought up to date on 2026-12-23, so check it against the code before using it.

This is the brief for an outside reviewer. It says what to review, what is already known, how to build and test, and what to hand back. The threat model (`design/0002-threat-model.md`) is the authors' own review; this audit is the check on it, so the reviewer should treat it as a map, not as a list of things already proven safe.

## 1. State of the findings

No audit is planned. When this brief was written, the code was ready for one: every other High finding in the threat model has a fix merged, and so do most of the Medium and Low ones:

| Finding | Fix | Ticket |
| -- | -- | -- |
| F-02 A2A URL in logs | Daemon redacts to scheme, host and port | THE-1998 |
| F-03 State directory permissions | 0700 directory, 0600 key and database on Unix | THE-1999 |
| F-04, F-05 Identity from a user-chosen claim; subject `*` rows | Load-time warnings; docs | THE-2000 |
| F-06 Peer suffix patterns and multi-`@` IDs | `*@<suffix>` matches only an ID with exactly one `@` | THE-2018 |
| F-07, F-13, F-14, F-16 Daemon hygiene | Epoch check, child output at `debug`, one clear error for a refused token, output and turn limits | THE-2004 |
| F-08 Tokens in WebSocket URLs | Docs: short-lived tokens only | THE-2005 |
| F-09 Run continues after the lease moves | Daemon releases the pickup and stops the run, for leases claimed through the daemon | THE-2016, THE-2017 |
| F-10 No client-side receipt verification | Daemon checks every receipt it receives | THE-2006 |
| F-11 Seed crosses in plaintext on a move | Seed sealed to a one-off key of the new home; warning until `releaseKey()` | THE-2005, THE-2019 |
| F-12 Payloads as untrusted model input | Docs next to `permission = "allow"`, untrusted-payload section | THE-2001 |
| F-17 Admission admits everything | Write and read limits in both hosts | THE-2002 |

These fixes are in scope. None has been checked by anyone but the authors and automated review.

## 2. One pass

The first version of this brief split the audit in two, because federation (spec section 12.5) had no code yet. It is now merged (THE-1929), with conformance cases 18, 19 and 22 run end to end over iroh (THE-2020). So the audit is one pass over everything in section 3, and it is done when its findings are filed.

If time is short, take the areas in the order given.

## 3. Scope

Priority order. The first four are where a bug costs the most.

| # | Area | Code | What to look for |
| -- | -- | -- | -- |
| 1 | Write path | `crates/core/src/write.rs`, `envelope.rs`, `schema.rs`, `card.rs`; `crates/core-wasm` | Any write that skips policy, leases or idempotency; schema checks that the wasm and native builds apply differently |
| 2 | Receipts and the chain | `crates/core/src/receipt.rs`, `read.rs`, `crates/jcs`, `packages/jcs`; the daemon's checks in `crates/daemon/src/receipts.rs` | Signing input that two canonicalizers produce differently; a receipt that verifies for content it does not cover; a forged, replayed or forked receipt the daemon accepts |
| 3 | Federation | `crates/core/src/federation.rs`; `crates/daemon/src/federation` (all); `packages/core/src/federation-endpoint.ts`, `host.ts` (`forward`, `query`); `peerPolicy` in `packages/standalone/src/policy.ts` | A frame accepted although it fails one of the nine checks of spec section 12.5; a machine speaking for an agent its peer policy does not list; replay; what a machine with no peer policy row can reach or cost the home; the limits in the threat model's section 6 (`rate.rs`, `Seen`, `admit.rs`, `handshakes.rs`, `readers.rs`, `outbox.rs`), and ways past them; ways around the signed link to the Bun host (`link.rs`), its bind address and its `Host` check |
| 4 | Homes and moves | `crates/core/src/home.rs`, `locate.rs`; `packages/core/src/home.ts`, `seal.ts`, `host.ts` (`prepareImport`, `move`, `import`, `releaseKey`); the same operations in `packages/worker/src/object.ts` | Import of a chain that should not verify; a moved board still accepting writes at the old home; the export's signature, and state it does not vouch for; the sealing scheme, and what it is bound to; recovery after an import cut short; the size limit a new home puts in its import key, or that the operator gives when a host signer holds the key; seed and import key handling |
| 5 | Identity and policy | `packages/standalone/src/tokens.ts`, `policy.ts`; `packages/worker/src/worker.ts`, `object.ts`, `held.ts` | Ways to act as another agent; edge-policy bypass (T2); the DO trusting `x-caravanserai-agent` or `x-caravanserai-hold` from anywhere but its Worker |
| 6 | Host surfaces | `packages/core/src/a2a.ts`, `mcp.ts`, `tools.ts`, `wake.ts`, `hub.ts`, `admission.ts`, `metrics-endpoint.ts` | Unauthenticated routes; token handling on WebSocket upgrade; admission limits that can be sidestepped |
| 7 | Daemon: wakes and running agents | The rest of `crates/daemon/src`, especially `daemon.rs`, `wake.rs`, `json.rs` (reading what other agents wrote), `api` (all), `sync.rs`, `home.rs`, `adapter` (all), `config.rs`, `store.rs`, `events.rs` | A wake, inbox page or home record trusted before it is checked; a home change followed without proof; ways a payload or a home's reply makes the daemon run something it was not configured to run; the MCP proxy's per-session secret, what it takes for an inbox call (`adapter/proxy/inbox.rs`), and a write it could miss in a request or an answer; tokens sent to the wrong place by the A2A or webhook adapter; file permissions; logs or the event log leaking tokens, URLs or payloads |
| 8 | Daemon: leases and the pre-push guard | `crates/daemon/src/pickup.rs`, `guard.rs`, `overlap.rs`, and claims seen by `adapter/proxy.rs` | A push the guard lets through without a lease held at the home; a pickup recorded for a claim the board did not commit, or that no longer holds the card; git or `agent-graph` output that misleads the guard |
| 9 | Packaging and release | `scripts/pack.ts`, `pack-check.ts`, `wasm-notices.py`; `.github/workflows/release-packages.yml` | A published package that differs from the source it names, or from the tarballs `pack:check` checked; who can start a publish; exposure of the npm token |
| 10 | Conformance suite | `packages/conformance`, `crates/core/tests/federation.rs`, `crates/daemon/tests/iroh_conformance.rs` | Security cases that are missing or pass for the wrong reason. Cases that need an optional driver hook are skipped without it; both hosts' own runs fail if their driver lacks one. Both hosts run the suite, so a gap here is a gap in both |

All of `crates/daemon/src` is in scope. Rows 2, 3 and 8 pull out the parts with their own risks, and row 7 is everything else.

Only the Bun host serves federation. The Durable Object host is always an HTTPS home and takes no federated frames.

The overlap check (`overlap.rs`) is a warning about duplicated work, not a security control. It is in scope only where it could weaken the guard it runs after.

Out of scope, as in the threat model section 1: the agents themselves, the OAuth issuer, Cloudflare's platform and the operating system. iroh and other dependencies are out of scope as code; how caravanserai uses them is in scope. Projects caravanserai borrows ideas from (Lightbulb, Reason Network, apparitor, ASP, mcp_agent_mail_rust) are out of scope as code; borrowed designs are in scope where caravanserai implements them.

## 4. Known and accepted

These are open or accepted on purpose. The reviewer does not need to report them again, but should report if one is worse than described here or in the threat model.

| Finding | Severity | What remains |
| -- | -- | -- |
| F-09 Run continues after the lease moves | Medium | A lease claimed outside the daemon, by an agent calling the board with its own token, has no pickup, so its run is not stopped. An agent that reads the board with its own token can acknowledge the end of its lease before the daemon reads it |
| F-10 A home can drop the newest receipts | Medium | The daemon sees only its own agents' receipts, so it cannot notice, and nothing else detects it today. Co-signatures are only a [draft](../spec/drafts/co-signatures.md) (THE-1925) |
| F-11 Two homes hold the board key after a move | Medium | Until the operator calls `releaseKey()` on the old home; the old home logs a warning |
| F-15 Same-user agents read each other's tokens | Medium | Documented: one OS user per agent |

Section 7.2 of the threat model lists the smaller limits that are accepted. The reviewer's view on their severity is welcome.

Section 7.1 of the threat model tracks every numbered finding. Check it against the commit under review: more may have changed by the time the audit starts.

## 5. Building and testing

- Rust: `cargo test --workspace`. `rust-toolchain.toml` pins 1.100.1, and rustup installs it, with the wasm target, on first use.
- The wasm core, which both hosts load: `cargo build --locked -p caravanserai-core-wasm --target wasm32-unknown-unknown --release`. Build it before the TypeScript tests: without `target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm`, both hosts' conformance suites are skipped, not failed.
- TypeScript: `bun install`, then `bun run test`. With the wasm build present, the conformance suite runs against both hosts.
- The daemon against a real Bun host: `cargo build --locked -p caravanserai-daemon`, then `bun run test` with `CARAVANSERAI_DAEMON_E2E=1`.
- Federation over iroh, with the wasm build and `bun install` done: `cargo test --locked -p caravanserai-daemon --test iroh_conformance` with `CARAVANSERAI_IROH_E2E=1`. It runs three machines on one, with relays off.
- Make sure nothing was skipped. `CARAVANSERAI_IROH_E2E=1` fails if bun or the wasm build is missing. `CARAVANSERAI_DAEMON_E2E=1` fails only if the daemon binary is missing; without the wasm build those tests are still skipped. Setting `CI=1` as well makes a missing wasm build fail every TypeScript suite that needs it. The CI workflow (`.github/workflows/canonical-json.yml`) runs with all three.
- The npm packages as a consumer installs them: `bun run pack:check`, after the wasm build (needs Python 3.11 or later).
- The Durable Object host's tests start `wrangler dev` themselves from `packages/worker/test/fixture/wrangler.jsonc`, under Node (wrangler does not forward requests under Bun). Deploying one is in `docs/hosts/durable-object.mdx`.
- The daemon's setup, federation included, is in `docs/daemon.mdx`; the Bun host's in `docs/standalone.mdx`.

The repository is public, and the reviewer may run anything locally. Testing against hosted homes needs the operator's agreement first.

## 6. What to hand back

- One finding per report: where (file and line, or route), what an attacker does, what they get, and how to reproduce it. A failing test or conformance case is the best reproduction.
- Severity on the threat model's scale (High, Medium, Low), with a sentence on why.
- A short note on anything in the threat model the reviewer disagrees with, including assumptions A1 to A4.
- The commit the review was done against.

Findings go to the maintainers privately, not in public issues or pull requests, until fixed. Use GitHub's private vulnerability reporting: "Report a vulnerability" on the repository's Security tab. Each accepted finding becomes a Linear ticket under THE-1913, linked from THE-2003, and is added to the threat model's findings table.
