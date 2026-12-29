// The conformance suite (spec/v1.md section 16, THE-1933). Each host's test
// file builds a HostDriver and calls runConformance; every case below then
// runs against that host through its MCP tools.
//
// Section 16 items and where they are checked:
//   1-3   cases/identity.ts       sender, edges, notify edges, token grammar,
//         tokens for one board
//   4-6   cases/idempotency.ts    conflict, same receipt, retry after revoke or rate limit
//   7     core: crates/core/tests/write_path.rs (no tool can start a write
//         inside another; the hosts queue writes per board)
//   8     cases/replies.ts        every invalid_reply reason
//   9-11  cases/cards.ts          prerequisites, generation, lease epoch, readiness, cascade
//   13    cases/cards.ts          review rules
//   12    cases/leases.ts         expiry. The board writes its expiries itself
//         and takes none from a client, so a replayed one and one for a stale
//         epoch are left to crates/core/tests/write_path.rs
//   14-16 cases/receipts.ts       chain verification, approval, heartbeats and
//         wake. Chains are checked with this package's verify.ts; the core's
//         own verifier: crates/core/tests/write_path.rs
//   14, 17, 18 and 21 have shared vectors (spec/vectors). Canonical bytes:
//         packages/jcs/test/vectors.test.ts, crates/jcs/tests/vectors.rs. The
//         rest: test/vectors.test.ts here, crates/core/tests/vectors.rs
//   18-19 frame checks and peer policy: crates/core/tests/federation.rs, and at
//         the Bun host packages/core/test/federation.test.ts. End to end over
//         iroh, through the daemon's home service to a real Bun host:
//         crates/daemon/tests/iroh_conformance.rs (THE-2020). A Durable Object
//         home is an https home and takes no federated frames.
//   20-21 cases/homes.ts          moving a board, home records: between two homes
//         of one host kind in each host's driver, and across host kinds (Bun
//         to Durable Object and back) in packages/worker/test/cross-host.test.ts.
//         A host only serves records. Refusing two that share a `since` is the
//         reader's part, so no driver here could fail it: the daemon's reader is
//         checked in crates/daemon/tests/home.rs, this package's in test/home.test.ts
//   22    query frames: the same two files, and end to end over iroh in
//         crates/daemon/tests/iroh_conformance.rs
//   23    cases/cards.ts          get_card. Passed leases: cases/leases.ts and
//         crates/core/tests/cards.rs
//   24    cases/cards.ts          details.retry. That every refusal has one is
//         checked on each call (schemas.ts). Each code and exception:
//         packages/core/test/mcp.test.ts, crates/daemon/src/federation/mcp.rs
//   25    cases/identity.ts       whoami. A `*`, a policy that cannot list its
//         edges and a list too long for an answer: crates/core/tests/cards.rs
//   26    cases/cards.ts          list_cards. Passed leases, cards that change
//         during a walk and the size of a page: crates/core/tests/cards.rs
//   27    cases/inbox.ts          inbox with wait_ms and seen. A host may always
//         answer sooner, so that it holds a call is for its own tests. Through
//         the daemon to an iroh home: crates/daemon/tests/iroh_conformance.rs
//
// Beyond section 16: cases/a2a.ts, the outward A2A projection (section 13).
//
// A server that no driver can reach into is tested from outside, by the
// command caravanserai-conformance (main.ts, live/). Its checks are its own.
//
// A few cases need a hook that a driver may leave out (the optional members
// of BoardHandle in driver.ts), or an argument that a home may lack. Without
// it they are reported as skipped.

import { describe } from "bun:test";
import a2a from "./cases/a2a";
import cards from "./cases/cards";
import homes from "./cases/homes";
import idempotency from "./cases/idempotency";
import identity from "./cases/identity";
import inbox from "./cases/inbox";
import leases from "./cases/leases";
import receipts from "./cases/receipts";
import replies from "./cases/replies";
import type { HostDriver } from "./driver";

export type { BoardHandle, HostDriver } from "./driver";

/** A case file: registers its tests; `driver` is valid once tests run. */
export type Case = (driver: () => HostDriver) => void;

export const CASES: Record<string, Case> = { identity, idempotency, replies, inbox, cards, leases, receipts, homes, a2a };

export function runConformance(driver: () => HostDriver): void {
  for (const [name, register] of Object.entries(CASES)) describe(name, () => register(driver));
}
