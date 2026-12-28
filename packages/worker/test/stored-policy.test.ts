// What keeps a board object's policy in step with its source, on a fake
// clock and a fake store. The object itself is tested in workerd
// (worker.test.ts, hibernation.test.ts).

import { describe, expect, test } from "bun:test";
import type { StandaloneConfig } from "../../standalone/src";
import { storedPolicy } from "../../standalone/src";
import { checkMaxAge, PolicyKeeper } from "../src/stored-policy";

const BOARD = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const edge = (subject: string) => ({ subject, action: "send:message", resource: "bob" });
const doc = (...edges: StandaloneConfig["edges"]) => JSON.stringify({ edges });
/** Lets alice send to bob. */
const P1 = doc(edge("alice"));
/** Lets nobody. */
const P2 = doc();
const DOWN = new Error("down");

/** A keeper whose store holds `now.text` (a function: what the read does), with all it did counted. */
function keeper(first: unknown, row?: string) {
  const state = { text: first, now: 0, row, reads: 0, opens: 0, replaces: 0 };
  const reports: [unknown, string][] = [];
  const source = storedPolicy(() => null);
  const kept = new PolicyKeeper({
    read: () => {
      state.reads++;
      return typeof state.text === "function" ? (state.text as () => unknown)() : state.text;
    },
    open: (text) => {
      state.opens++;
      const { policy, replace } = source.open(text, BOARD);
      return { policy, replace: (next) => (state.replaces++, replace(next)) };
    },
    maxAgeMs: 30_000,
    stored: () => state.row,
    report: (error, during) => void reports.push([error, during]),
    now: () => state.now,
  });
  return { state, reports, kept, allowed: () => kept.policy?.edge("alice", "bob", "message") };
}
const fail = () => {
  throw DOWN;
};

describe("PolicyKeeper", () => {
  test("reads again only once the last read is maxAgeMs old, and takes the same text for no change", async () => {
    const { state, reports, kept, allowed } = keeper(P1);
    expect(kept.policy).toBeUndefined();
    await kept.refresh();
    expect([state.reads, allowed(), kept.text]).toEqual([1, true, P1]);
    state.now = 29_999;
    await kept.refresh();
    expect(state.reads).toBe(1);
    state.now = 30_000;
    await kept.refresh();
    expect([state.reads, state.opens, state.replaces]).toEqual([2, 1, 0]);
    // A clock set back does not hold the next read off.
    state.now = 10_000;
    await kept.refresh();
    expect(state.reads).toBe(3);
    expect(reports).toEqual([]);
  });

  test("callers at the same time share one read, and wait for it", async () => {
    const { state, kept, allowed } = keeper(P1);
    await Promise.all(Array.from({ length: 10 }, () => kept.refresh()));
    expect(state.reads).toBe(1);
    // With a policy in force too: the one that comes second does not go on under the old one.
    state.now = 30_000;
    const slow = Promise.withResolvers<string>();
    state.text = () => slow.promise;
    const seen = [kept.refresh(), kept.refresh()].map((r) => r.then(allowed));
    slow.resolve(P2);
    expect(await Promise.all(seen)).toEqual([false, false]);
    expect(state.reads).toBe(2);
  });

  test("a failed read leaves the policy in force, and counts as a read", async () => {
    const { state, reports, kept, allowed } = keeper(P1);
    await kept.refresh();
    state.now = 30_000;
    state.text = fail;
    await kept.refresh();
    expect(allowed()).toBe(true);
    expect(reports).toEqual([[DOWN, "policy refresh"]]);
    state.text = P2;
    state.now = 59_999;
    await kept.refresh();
    expect([state.reads, allowed()]).toEqual([2, true]);
    state.now = 60_000;
    await kept.refresh();
    expect([state.reads, allowed(), kept.text]).toEqual([3, false, P2]);
    expect(reports).toHaveLength(1);
  });

  test("a document with a mistake is refused whole", async () => {
    const { state, reports, kept, allowed } = keeper(P1);
    await kept.refresh();
    state.now = 30_000;
    state.text = doc(edge("carol"), { ...edge("carol"), action: "message" });
    await kept.refresh();
    expect([allowed(), kept.policy!.edge("carol", "bob", "message"), kept.text]).toEqual([true, false, P1]);
    expect(reports).toEqual([[expect.any(Error), "policy refresh"]]);
  });

  test("with nothing in force, a failed read falls back to the stored document", async () => {
    const { state, reports, kept, allowed } = keeper(fail, P1);
    await kept.refresh();
    expect([allowed(), kept.text]).toEqual([true, P1]);
    expect(reports).toEqual([[DOWN, "policy refresh"]]);
    // It counts as in force: the next try waits.
    await kept.refresh();
    expect(state.reads).toBe(1);
    state.now = 30_000;
    state.text = P2;
    await kept.refresh();
    expect(allowed()).toBe(false);
  });

  test("with no stored document either, nothing is in force and each call tries again", async () => {
    const { state, reports, kept, allowed } = keeper(fail);
    await kept.refresh();
    expect([kept.policy, kept.text]).toEqual([undefined, undefined]);
    expect(reports).toEqual([[DOWN, "policy load"]]);
    state.text = P1;
    await kept.refresh();
    expect([state.reads, allowed()]).toEqual([2, true]);
  });

  test("a read that ended while a call waited is the call's own, good or bad", async () => {
    const { state, kept, allowed } = keeper(fail);
    const came = kept.reads;
    await kept.refresh();
    await kept.refresh(came);
    expect([state.reads, kept.policy]).toEqual([1, undefined]);
    // A call that comes later tries for itself, and one that comes during a read shares it.
    state.text = P1;
    const later = kept.reads;
    await Promise.all([kept.refresh(later), kept.refresh(later)]);
    expect([state.reads, allowed()]).toEqual([2, true]);
    await kept.refresh(later);
    expect(state.reads).toBe(2);
  });

  test("a stored document that is refused too is reported with the first failure", async () => {
    const { reports, kept } = keeper(fail, "not json");
    await kept.refresh();
    expect([kept.policy, kept.text]).toEqual([undefined, undefined]);
    expect(reports).toEqual([[DOWN, "policy load"], [expect.any(Error), "policy load"]]);
    expect(reports[1]![0]).not.toBe(DOWN);
  });

  test("anything but a string is no document", async () => {
    for (const nothing of [null, undefined, 1, {}, async () => null]) {
      const { reports, kept } = keeper(nothing);
      await kept.refresh();
      expect(reports).toEqual([[new Error("the policy source gave no document"), "policy load"]]);
    }
  });

  test("a read that never ends is given up after 5 seconds, and what it does later is ignored", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const late = Promise.withResolvers<string>();
      const { reports, kept, allowed } = keeper(() => late.promise, P1);
      const start = performance.now();
      await kept.refresh();
      expect(performance.now() - start).toBeGreaterThan(4_900);
      expect(reports).toEqual([[new Error("the policy source gave no document within 5 seconds"), "policy refresh"]]);
      late.reject(DOWN);
      await Bun.sleep(20);
      expect(unhandled).toEqual([]);
      expect(allowed()).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 20_000);

  test("a report that throws does not reach the caller", async () => {
    const kept = new PolicyKeeper({ read: fail, open: fail, maxAgeMs: 0, stored: () => undefined, report: fail });
    await kept.refresh();
    expect(kept.policy).toBeUndefined();
  });
});

test("maxAgeMs is a whole number up to an hour", () => {
  expect(checkMaxAge(undefined)).toBe(30_000);
  for (const good of [0, 1, 3_600_000]) expect(checkMaxAge(good)).toBe(good);
  for (const bad of [-1, 1.5, Number.NaN, 3_600_001]) {
    expect(() => checkMaxAge(bad)).toThrow(new RangeError("the policy source's maxAgeMs must be a whole number from 0 to 3600000"));
  }
});
