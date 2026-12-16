# Audit brief: independent security review

Status: **open** 2026-12-15 (THE-2003, finding F-01). Written against `main` at d574a4e.

This is the brief for an outside reviewer. It says what to review, what is already known, how to build and test, and what to hand back. The threat model (`design/0002-threat-model.md`) is the authors' own review; this audit is the check on it, so the reviewer should treat it as a map, not as a list of things already proven safe.

## 1. Why now

The threat model's other High findings are fixed and merged:

| Finding | Fix | Ticket |
| -- | -- | -- |
| F-02 A2A URL in logs | Daemon redacts to scheme, host and port | THE-1998 |
| F-03 State directory permissions | 0700 directory, 0600 key and database on Unix | THE-1999 |
| F-04 Identity from a user-chosen claim | Load-time warning when `agentClaim` is not `sub`; docs | THE-2000 |
| F-12 Payloads as untrusted model input | Docs next to `permission = "allow"`, untrusted-payload section | THE-2001 |
| F-17 Admission admits everything | Section 6 defaults in both hosts | THE-2002 |

The audit has to finish before the Reliquary-TC integration or the standalone package reaches outside users.

## 2. Phases

Federation (spec section 12.5, THE-1929) has no code yet, so the audit runs in two phases. THE-2003 closes after phase 2.

- **Phase 1, now:** everything in section 3 except federation.
- **Phase 2, when THE-1929 merges:** federation (machine keys, `forward` frames, peer policy, encrypted seed transfer on move), plus a re-check of whatever phase 1 changed.

## 3. Scope

Priority order. The first three are where a bug costs the most.

| # | Area | Code | What to look for |
| -- | -- | -- | -- |
| 1 | Write path | `crates/core/src/write.rs`, `envelope.rs`, `schema.rs`, `card.rs`; `crates/core-wasm` | Any write that skips policy, leases or idempotency; schema checks that the wasm and native builds apply differently |
| 2 | Receipts and the chain | `crates/core/src/receipt.rs`, `read.rs`, `crates/jcs`, `packages/jcs` | Signing input that two canonicalizers produce differently; a receipt that verifies for content it does not cover |
| 3 | Homes and moves | `crates/core/src/home.rs`, `locate.rs`; `packages/core/src/home.ts`, `host.ts` (`move`, `import`, `releaseKey`) | Import of a chain that should not verify; a moved board still accepting writes at the old home; seed handling |
| 4 | Identity and policy | `packages/standalone/src/tokens.ts`, `policy.ts`; `packages/worker/src/worker.ts`, `object.ts` | Ways to act as another agent; edge-policy bypass (T2); the DO trusting `x-caravanserai-agent` from anywhere but its Worker |
| 5 | Host surfaces | `packages/core/src/a2a.ts`, `mcp.ts`, `tools.ts`, `wake.ts`, `hub.ts`, `admission.ts`, `metrics-endpoint.ts` | Unauthenticated routes; token handling on WebSocket upgrade; admission limits that can be sidestepped |
| 6 | Daemon | `crates/daemon/src` (all), especially `adapter/proxy.rs`, `adapter/acp.rs`, `config.rs`, `store.rs` | Ways a payload or a home's reply makes the daemon run something it was not configured to run; the proxy's per-session secret; file permissions; logs that leak tokens or URLs |
| 7 | Conformance suite | `packages/conformance` | Security cases that are missing or pass for the wrong reason. Both hosts run it, so a gap here is a gap in both |

Out of scope, as in the threat model section 1: the agents themselves, the OAuth issuer, Cloudflare's platform and the operating system. Projects caravanserai borrows ideas from (Lightbulb, Reason Network, apparitor, ASP, mcp_agent_mail_rust) are out of scope as code; borrowed designs are in scope where caravanserai implements them.

## 4. Known and accepted

These findings are open on purpose, with the fix planned in the ticket shown. The reviewer does not need to report them again, but should report if one is worse than the threat model says.

| Finding | Severity | Planned fix |
| -- | -- | -- |
| F-06 Peer suffix patterns and multi-`@` IDs | Medium | Conformance case in THE-1929 |
| F-07 `epoch` used in the wake prompt without a grammar check | Low | Daemon fix |
| F-08 `?token=` on WebSocket upgrades | Medium | Short-lived tokens for browser wake, documented |
| F-09 Run continues after the lease moves | Medium | THE-1928 |
| F-10 No client-side receipt verification | Medium | Daemon feature; co-signing in THE-1925 |
| F-11 Old home keeps the seed until `releaseKey()` | Medium | Warning now; encrypted transfer in THE-1929 |
| F-13 Child output logged at `info` | Low | Daemon fix |
| F-14 Revoked token retried forever | Low | Daemon fix |
| F-15 Same-user agents read each other's tokens | Medium | Documented: one OS user per agent |
| F-16 Unbounded child lines, no ACP turn timeout | Medium | Daemon fix |

Check each against the commit under review: some may be fixed by the time the audit starts.

## 5. Building and testing

- Rust: `cargo test --workspace` (Rust 1.88 or later).
- The wasm core, which both hosts load: `rustup target add wasm32-unknown-unknown`, then `cargo build --locked -p caravanserai-core-wasm --target wasm32-unknown-unknown --release`. Build it before the TypeScript tests: without `target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm`, both hosts' conformance suites are skipped, not failed.
- TypeScript: `bun install`, then `bun test`. With the wasm build present, the conformance suite runs against both hosts.
- The Durable Object host's tests start `wrangler dev` themselves from `packages/worker/test/fixture/wrangler.jsonc`, under Node (wrangler does not forward requests under Bun). Deploying one is in `docs/hosts/durable-object.mdx`.
- The daemon's setup is in `docs/daemon.mdx`; the Bun host's in `docs/standalone.mdx`.

The reviewer gets read access to the repository and may run anything locally. Testing against hosted homes needs the operator's agreement first.

## 6. What to hand back

- One finding per issue: where (file and line, or route), what an attacker does, what they get, and how to reproduce it. A failing test or conformance case is the best reproduction.
- Severity on the threat model's scale (High, Medium, Low), with a sentence on why.
- A short note on anything in the threat model the reviewer disagrees with, including assumptions A1 to A4.
- The commit the review was done against.

Findings go to the maintainers privately, not in public issues, until fixed. Each accepted finding becomes a Linear ticket under THE-1913, linked from THE-2003, and is added to the threat model's findings table.
