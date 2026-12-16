// The conformance suite (spec/v1.md section 16, THE-1933). Each host's test
// file builds a HostDriver and calls runConformance; every case below then
// runs against that host through its MCP tools.
//
// Section 16 items and where they are checked:
//   1-3   cases/identity.ts       sender, edges, notify edges, token grammar
//   4-6   cases/idempotency.ts    conflict, same receipt, retry after revoke or rate limit
//   7     core: crates/core/tests/write_path.rs (no tool can start a write
//         inside another; the hosts queue writes per board)
//   8     cases/replies.ts        every invalid_reply reason
//   9-11  cases/cards.ts          prerequisites, generation, lease epoch, readiness, cascade
//   13    cases/cards.ts          review rules
//   12    cases/leases.ts         expiry
//   14-16 cases/receipts.ts       chain verification, approval, heartbeats and wake
//   17    shared vectors: packages/jcs/test/vectors.test.ts, crates/jcs/tests/vectors.rs
//   18-19 frame checks and peer policy: crates/core/tests/federation.rs, and at
//         the Bun host packages/core/test/federation.test.ts. Over iroh end to
//         end they wait for the daemon (THE-1929 part C): todo below. A Durable
//         Object home is an https home and takes no federated frames.
//   20-21 cases/homes.ts          moving a board, home records (between two homes
//         of one host kind; a move across host kinds is a todo below)
//   22    query frames: the same two files; end to end over iroh, todo below
//
// Beyond section 16: cases/a2a.ts, the outward A2A projection (section 13).

import { describe, test } from "bun:test";
import a2a from "./cases/a2a";
import cards from "./cases/cards";
import homes from "./cases/homes";
import idempotency from "./cases/idempotency";
import identity from "./cases/identity";
import leases from "./cases/leases";
import receipts from "./cases/receipts";
import replies from "./cases/replies";
import type { HostDriver } from "./driver";

export type { BoardHandle, HostDriver } from "./driver";

/** A case file: registers its tests; `driver` is valid once tests run. */
export type Case = (driver: () => HostDriver) => void;

export const CASES: Record<string, Case> = { identity, idempotency, replies, cards, leases, receipts, homes, a2a };

export function runConformance(driver: () => HostDriver): void {
  for (const [name, register] of Object.entries(CASES)) describe(name, () => register(driver));
  test.todo("18: federation frames failing any check of section 12.5 are dropped, end to end over iroh (THE-1929 part C)");
  test.todo("19: a forward from a machine that peer policy does not allow for the named agent is refused (unauthenticated), before the duplicate check, end to end over iroh (THE-1929 part C)");
  test.todo("20: a board moved from a Bun home to a Durable Object home (and back) verifies across the move and answers old retries (THE-1997 follow-up: needs both runtimes in one test)");
  test.todo("22: inbox, ack and ready work through query frames, and an inbox answer stays within the federation limit, end to end over iroh (THE-1929 part C)");
}
