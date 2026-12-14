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
//   18    federation is not built yet (THE-1929): todo below

import { describe, test } from "bun:test";
import cards from "./cases/cards";
import idempotency from "./cases/idempotency";
import identity from "./cases/identity";
import leases from "./cases/leases";
import receipts from "./cases/receipts";
import replies from "./cases/replies";
import type { HostDriver } from "./driver";

export type { BoardHandle, HostDriver } from "./driver";

/** A case file: registers its tests; `driver` is valid once tests run. */
export type Case = (driver: () => HostDriver) => void;

export const CASES: Record<string, Case> = { identity, idempotency, replies, cards, leases, receipts };

export function runConformance(driver: () => HostDriver): void {
  for (const [name, register] of Object.entries(CASES)) describe(name, () => register(driver));
  test.todo("18: federation frames failing any check of section 12.5 are dropped (THE-1929)");
  test.todo("19: a forward from a machine peer policy does not allow is refused before the duplicate check (THE-1929)");
  test.todo("20: after board.move the old home refuses with moved, and the chain and old receipts carry over (THE-1916)");
  test.todo("21: home records verify against the board key and the highest since wins (THE-1916)");
}
