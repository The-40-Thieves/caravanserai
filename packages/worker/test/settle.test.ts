// A settle pass over a fake board: every failure is reported, including the
// core finding no passed lease where the clock says one has passed.

import { describe, expect, test } from "bun:test";
import { RETRY_MS, settle, type Open } from "../src/settle";

function fake(expire: unknown, paced: Record<string, unknown> = { drained: 0 }): { open: Open; writes: unknown[] } {
  const writes: unknown[] = [];
  const board = {
    drain: () => ({ drained: 0 }),
    drainPaced: () => paced,
    read: () => ({ ok: { at: 500, card: "C1" } }),
    write: (req: unknown) => {
      writes.push(req);
      return expire as Record<string, unknown>;
    },
  };
  return { open: { board: board as unknown as Open["board"], now: () => 1_000 }, writes };
}

describe("settle", () => {
  test("an expiry the core refuses is reported, then retried later", () => {
    const { open, writes } = fake({ ok: null });
    const reported: unknown[] = [];
    expect(settle(open, (e) => reported.push(e))).toEqual({ state: "failed", at: 1_000 + RETRY_MS });
    expect(writes).toEqual([{ op: "expire", card: "C1" }]);
    expect(reported).toHaveLength(1);
    expect(String(reported[0])).toContain("found no passed lease");
  });

  test("a failed expiry is reported, then retried later", () => {
    const { open } = fake({ host_error: "disk" });
    const reported: unknown[] = [];
    expect(settle(open, (e) => reported.push(e))).toEqual({ state: "failed", at: 1_000 + RETRY_MS });
    expect(reported).toHaveLength(1);
  });

  test("an expiry refused with moved ends the pass: nothing reported, nothing scheduled", () => {
    const { open, writes } = fake({ error: "moved", message: "board has moved", details: { home: "https://b.example/boards/x" } });
    const reported: unknown[] = [];
    expect(settle(open, (e) => reported.push(e))).toEqual({ state: "done", at: null });
    expect(writes).toEqual([{ op: "expire", card: "C1" }]);
    expect(reported).toHaveLength(0);
  });

  test("a passed lease expires while the cascade pacer waits; the pass comes back when it allows", () => {
    // One passed lease (C1), then the next lease is far off.
    const leases = [{ at: 500, card: "C1" }, { at: 9_000, card: "C2" }];
    const writes: unknown[] = [];
    let paced = 0;
    const board = {
      drain: () => ({ drained: 0 }),
      drainPaced: () => {
        paced++;
        return { drained: 3, more: true, wait_ms: 40 };
      },
      read: () => ({ ok: leases[0] }),
      write: (req: unknown) => {
        writes.push(req);
        leases.shift();
        return { ok: {} };
      },
    };
    const open = { board: board as unknown as Open["board"], now: () => 1_000 };
    expect(settle(open, () => {})).toEqual({ state: "more", at: 1_040 });
    expect(writes).toEqual([{ op: "expire", card: "C1" }]);
    // The pacer waits, so the expiry's cascades are not drained in this pass.
    expect(paced).toBe(1);
  });

  test("the next pass is timed by the lease when it comes before the pacer allows", () => {
    const { open } = fake({ ok: {} }, { drained: 3, more: true, wait_ms: 40 });
    const board = open.board as unknown as { read: () => unknown };
    board.read = () => ({ ok: { at: 1_010, card: "C1" } });
    expect(settle(open, () => {})).toEqual({ state: "more", at: 1_010 });
  });

  test("an unpaced pass (a sweep) uses the plain drain", () => {
    const { open, writes } = fake({ ok: null }, { drained: 3, more: true, wait_ms: 40 });
    expect(settle(open, () => {}, false).state).toBe("failed");
    expect(writes).toEqual([{ op: "expire", card: "C1" }]);
  });
});
