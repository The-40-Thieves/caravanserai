// The admission limits of design/0002-threat-model.md section 6, one by one,
// on a clock the test moves.

import { describe, expect, test } from "bun:test";
import { Admission, type AdmitRequest, Buckets, DEFAULT_LIMITS, HOSTED_LIMITS, type Limits, PRUNE_AT, PRUNE_TO } from "../src/admission";

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const OTHER = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";

function request(over: Partial<AdmitRequest> = {}): AdmitRequest {
  return {
    board: BOARD,
    sender: "alice",
    kind: "message",
    recipient: "bob",
    card: null,
    bytes: 200,
    lease_ms: null,
    waiting: 0,
    stored_bytes: 0,
    sender_stored_bytes: 0,
    renewed_at: null,
    held_lease_ms: null,
    finishing: false,
    ...over,
  };
}

/** An Admission whose limits are all off except the ones given. */
function only(limits: Partial<Limits>, clock: { t: number }): Admission {
  const off: Partial<Limits> = {
    writesPerSender: null,
    writesPerBoard: null,
    heartbeatDivisor: null,
    createsPerHour: null,
    waitingDeliveries: null,
    storedBytes: null,
    storedBytesPerSender: null,
    leaseMsMax: null,
    cascades: null,
    readsPerAgent: null,
    wakeConnections: null,
    heldCalls: null,
  };
  return new Admission({ ...off, ...limits }, () => clock.t);
}

/** Admit a write and, when admitted, report it committed (as the board does). */
function commit(a: Admission, r: AdmitRequest) {
  const limited = a.admit(r);
  a.finish(limited === undefined);
  return limited;
}

describe("Admission", () => {
  test("the defaults are the threat model's", () => {
    expect(DEFAULT_LIMITS).toEqual({
      writesPerSender: { perSecond: 20, burst: 100 },
      writesPerBoard: { perSecond: 200, burst: 1_000 },
      heartbeatDivisor: 10,
      createsPerHour: 1_000,
      waitingDeliveries: 10_000,
      storedBytes: 1024 ** 3,
      storedBytesPerSender: 1024 ** 3 / 4,
      leaseMsMax: null,
      cascades: { perSecond: 100, burst: 100 },
      cascadeBatch: 10,
      readsPerAgent: { perSecond: 20, burst: 50 },
      wakeConnections: 4,
      heldCalls: 3,
    });
    expect(HOSTED_LIMITS.leaseMsMax).toBe(1_800_000);
    expect(new Admission().limits).toEqual(DEFAULT_LIMITS);
  });

  test("writes per sender: a burst, then the sustained rate", () => {
    const clock = { t: 0 };
    const a = only({ writesPerSender: { perSecond: 20, burst: 100 } }, clock);
    for (let i = 0; i < 100; i++) expect(a.admit(request())).toBeUndefined();
    expect(a.admit(request())).toEqual({ retry_after_ms: 50, limit: "writes_per_sender" });
    // Another sender, and the same sender on another board, have their own buckets.
    expect(a.admit(request({ sender: "carol" }))).toBeUndefined();
    expect(a.admit(request({ board: OTHER }))).toBeUndefined();
    clock.t = 50;
    expect(a.admit(request())).toBeUndefined();
    expect(a.admit(request())?.limit).toBe("writes_per_sender");
  });

  test("writes per board count every sender", () => {
    const clock = { t: 0 };
    const a = only({ writesPerBoard: { perSecond: 200, burst: 3 } }, clock);
    for (const sender of ["a1", "a2", "a3"]) expect(commit(a, request({ sender }))).toBeUndefined();
    expect(a.admit(request({ sender: "a4" }))).toEqual({ retry_after_ms: 5, limit: "writes_per_board" });
  });

  test("a write one limit refuses costs nothing against the others", () => {
    const clock = { t: 0 };
    const a = only({ writesPerSender: { perSecond: 1, burst: 1 }, writesPerBoard: { perSecond: 1, burst: 2 } }, clock);
    expect(commit(a, request())).toBeUndefined();
    // alice's bucket is empty, so the board's token is not spent...
    expect(commit(a, request())?.limit).toBe("writes_per_sender");
    expect(commit(a, request())?.limit).toBe("writes_per_sender");
    // ...and carol still gets the board's second one.
    expect(commit(a, request({ sender: "carol" }))).toBeUndefined();
    expect(a.admit(request({ sender: "dave" }))?.limit).toBe("writes_per_board");
  });

  test("a write refused after admission spends the sender's tokens, never the board's", () => {
    const clock = { t: 0 };
    const a = only({ writesPerSender: { perSecond: 1, burst: 2 }, writesPerBoard: { perSecond: 1, burst: 1 } }, clock);
    // mallory's writes pass admission, then the edge check refuses them.
    for (let i = 0; i < 2; i++) {
      expect(a.admit(request({ sender: "mallory" }))).toBeUndefined();
      a.finish(false);
    }
    expect(a.admit(request({ sender: "mallory" }))?.limit).toBe("writes_per_sender");
    // The board's one token is still there for alice.
    expect(commit(a, request())).toBeUndefined();
    expect(a.admit(request({ sender: "carol" }))?.limit).toBe("writes_per_board");
  });

  test("card.create per hour", () => {
    const clock = { t: 0 };
    const a = only({ createsPerHour: 2 }, clock);
    const create = (sender = "alice") => a.admit(request({ kind: "card.create", recipient: "@board", card: "T", waiting: null, sender }));
    expect(create()).toBeUndefined();
    expect(create()).toBeUndefined();
    expect(create()).toEqual({ retry_after_ms: 1_800_000, limit: "creates_per_hour" });
    // Other kinds and other senders are not counted.
    expect(a.admit(request())).toBeUndefined();
    expect(create("carol")).toBeUndefined();
    clock.t = 1_800_000;
    expect(create()).toBeUndefined();
  });

  test("heartbeats at most every lease_ms / 10", () => {
    const clock = { t: 10_000 };
    const a = only({ heartbeatDivisor: 10 }, clock);
    const hb = { kind: "card.heartbeat", recipient: "@board", card: "T", waiting: null, lease_ms: 60_000, held_lease_ms: 60_000, finishing: true };
    expect(a.admit(request({ ...hb, renewed_at: 5_000 }))).toEqual({ retry_after_ms: 1_000, limit: "heartbeat" });
    expect(a.admit(request({ ...hb, renewed_at: 4_000 }))).toBeUndefined();
    // A heartbeat on a card with no lease to renew is the core's to refuse.
    expect(a.admit(request({ ...hb, renewed_at: null, held_lease_ms: null }))).toBeUndefined();
  });

  test("deliveries waiting refuse agent kinds only", () => {
    const a = only({ waitingDeliveries: 3 }, { t: 0 });
    expect(a.admit(request({ waiting: 2 }))).toBeUndefined();
    expect(a.admit(request({ waiting: 3 }))).toEqual({ retry_after_ms: 5_000, limit: "waiting_deliveries" });
    // Card kinds carry no backlog and still commit.
    expect(a.admit(request({ kind: "card.transition", recipient: "@board", card: "T", waiting: null }))).toBeUndefined();
  });

  test("a full board refuses all but small finishing writes", () => {
    const cap = 100_000;
    const a = only({ storedBytes: cap }, { t: 0 });
    const refused = { retry_after_ms: 60_000, limit: "stored_bytes" };
    expect(a.admit(request({ stored_bytes: cap - 200 }))).toBeUndefined();
    expect(a.admit(request({ stored_bytes: cap - 199 }))).toEqual(refused);
    const finishing = { stored_bytes: cap, finishing: true };
    for (const kind of ["card.heartbeat", "card.transition", "result"]) {
      expect(a.admit(request({ ...finishing, kind, bytes: 4_096 }))).toBeUndefined();
      // A larger one is held to the cap like any write.
      expect(a.admit(request({ ...finishing, kind, bytes: 4_097 }))).toEqual(refused);
      expect(a.admit(request({ ...finishing, kind, stored_bytes: cap - 4_097, bytes: 4_097 }))).toBeUndefined();
    }
  });

  test("past a tenth over the cap, only small terminal transitions are taken", () => {
    const a = only({ storedBytes: 100_000 }, { t: 0 });
    const refused = { retry_after_ms: 60_000, limit: "stored_bytes" };
    for (const kind of ["card.heartbeat", "result"]) {
      expect(a.admit(request({ kind, finishing: true, stored_bytes: 109_800 }))).toBeUndefined();
      expect(a.admit(request({ kind, finishing: true, stored_bytes: 109_801 }))).toEqual(refused);
    }
    const end = { kind: "card.transition", stored_bytes: 5_000_000 };
    expect(a.admit(request({ ...end, finishing: true, bytes: 4_096 }))).toBeUndefined();
    expect(a.admit(request({ ...end, finishing: true, bytes: 4_097 }))).toEqual(refused);
    // One to a state that is not terminal finishes nothing.
    expect(a.admit(request(end))).toEqual(refused);
  });

  test("a sender past its share of the stored bytes is refused, and only that sender", () => {
    const a = only({ storedBytes: 1_000_000, storedBytesPerSender: 100_000 }, { t: 0 });
    const refused = { retry_after_ms: 60_000, limit: "stored_bytes_per_sender" };
    const alice = { stored_bytes: 500_000, sender_stored_bytes: 99_800 };
    expect(a.admit(request(alice))).toBeUndefined();
    expect(a.admit(request({ ...alice, bytes: 201 }))).toEqual(refused);
    expect(a.admit(request({ ...alice, bytes: 201, sender: "carol", sender_stored_bytes: 0 }))).toBeUndefined();
    // Small finishing writes pass the share as they pass the board's cap.
    const full = { ...alice, sender_stored_bytes: 100_000 };
    expect(a.admit(request({ ...full, kind: "result", finishing: true, bytes: 4_096 }))).toBeUndefined();
    expect(a.admit(request({ ...full, kind: "result", finishing: true, bytes: 4_097 }))).toEqual(refused);
    const over = { ...alice, sender_stored_bytes: 110_000, finishing: true };
    expect(a.admit(request({ ...over, kind: "card.heartbeat" }))).toEqual(refused);
    expect(a.admit(request({ ...over, kind: "card.transition" }))).toBeUndefined();
    // Off, one sender may use the whole board.
    expect(only({ storedBytes: 1_000_000 }, { t: 0 }).admit(request({ sender_stored_bytes: 900_000 }))).toBeUndefined();
  });

  test("a lease longer than the cap is refused", () => {
    const a = only({ leaseMsMax: 1_800_000 }, { t: 0 });
    const claim = { kind: "card.claim", recipient: "@board", card: "T", waiting: null };
    expect(a.admit(request({ ...claim, lease_ms: 1_800_000 }))).toBeUndefined();
    expect(a.admit(request({ ...claim, lease_ms: 1_800_001 }))).toEqual({ retry_after_ms: 60_000, limit: "lease_ms" });
  });

  test("reads per agent", () => {
    const clock = { t: 0 };
    const a = only({ readsPerAgent: { perSecond: 20, burst: 2 } }, clock);
    expect(a.read(BOARD, "bob")).toBeUndefined();
    expect(a.read(BOARD, "bob")).toBeUndefined();
    expect(a.read(BOARD, "bob")).toEqual({ retry_after_ms: 50, limit: "reads_per_agent" });
    expect(a.read(BOARD, "carol")).toBeUndefined();
    expect(a.read(OTHER, "bob")).toBeUndefined();
    clock.t = 50;
    expect(a.read(BOARD, "bob")).toBeUndefined();
  });

  test("wake connections", () => {
    const a = only({ wakeConnections: 4 }, { t: 0 });
    expect(a.wake(3)).toBeUndefined();
    expect(a.wake(4)).toEqual({ retry_after_ms: 1_000, limit: "wake_connections" });
    expect(only({}, { t: 0 }).wake(1_000)).toBeUndefined();
  });

  test("held calls", () => {
    const a = only({ heldCalls: 3 }, { t: 0 });
    expect([a.hold(2), a.hold(3)]).toEqual([true, false]);
    a.replace({ heldCalls: 1 });
    expect([a.hold(0), a.hold(1)]).toEqual([true, false]);
    expect(only({}, { t: 0 }).hold(1_000)).toBe(true);
    expect(() => a.replace({ heldCalls: 0 })).toThrow("heldCalls");
  });

  test("the cascade pacer spends one token per cascade written, per board", () => {
    const clock = { t: 0 };
    const a = only({ cascades: { perSecond: 100, burst: 2 }, cascadeBatch: 5 }, clock);
    const p = a.pacer(BOARD);
    expect(p.batch).toBe(5);
    expect(p.wait()).toBe(0);
    p.took();
    // Asking is free.
    expect(p.wait()).toBe(0);
    p.took();
    expect(p.wait()).toBe(10);
    expect(a.pacer(OTHER).wait()).toBe(0);
    clock.t = 10;
    expect(p.wait()).toBe(0);
    // With cascades off, nothing waits.
    expect(only({}, clock).pacer(BOARD).wait()).toBe(0);
  });

  test("refuses limits that make no sense", () => {
    expect(() => new Admission({ writesPerSender: { perSecond: 0, burst: 1 } })).toThrow("writesPerSender.perSecond");
    expect(() => new Admission({ cascades: { perSecond: 1, burst: 0 } })).toThrow("cascades.burst");
    expect(() => new Admission({ storedBytes: -1 })).toThrow("storedBytes");
    expect(() => new Admission({ storedBytesPerSender: 0 })).toThrow("storedBytesPerSender");
    expect(() => new Admission({ cascadeBatch: 0 })).toThrow("cascadeBatch");
  });
});

describe("Admission.replace", () => {
  const slow = { perSecond: 0.001, burst: 3 };
  /** How many writes of `sender` are admitted before one is refused, at most 50. */
  const spree = (a: Admission, sender: string) => {
    for (let n = 0; n < 50; n++) if (commit(a, request({ sender }))) return n;
    return 50;
  };
  /** What replace() is given for `limits` alone, as `only` gives the constructor. */
  const alone = (limits: Partial<Limits>) => only(limits, { t: 0 }).limits;

  test("the new limits are in force at once, the ones not named at their defaults", () => {
    const a = only({ leaseMsMax: 1_000 }, { t: 0 });
    a.replace({ leaseMsMax: 2_000 });
    expect(a.limits).toEqual({ ...DEFAULT_LIMITS, leaseMsMax: 2_000 });
    expect(a.admit(request({ kind: "card.claim", lease_ms: 1_500 }))).toBeUndefined();
    expect(a.admit(request({ kind: "card.claim", lease_ms: 2_001 }))).toMatchObject({ limit: "lease_ms" });
    expect([a.wake(3), a.wake(4)]).toEqual([undefined, { retry_after_ms: 1_000, limit: "wake_connections" }]);
    a.replace({ wakeConnections: 2 });
    expect(a.wake(2)).toMatchObject({ limit: "wake_connections" });
  });

  test("limits that make no sense throw, and change nothing", () => {
    const a = only({ writesPerSender: slow, wakeConnections: 1 }, { t: 0 });
    const before = a.limits;
    expect(() => a.replace({ wakeConnections: 9, readsPerAgent: { perSecond: 1, burst: 0 } })).toThrow("readsPerAgent.burst");
    expect(a.limits).toBe(before);
    expect(a.wake(1)).toMatchObject({ limit: "wake_connections" });
    expect(spree(a, "alice")).toBe(3);
  });

  test("what a bucket holds stays: a higher burst gives nothing at once, a lower one cuts", () => {
    const clock = { t: 0 };
    const a = only({ writesPerSender: slow }, clock);
    commit(a, request());
    commit(a, request());
    commit(a, request({ sender: "carol" }));
    a.replace(alone({ writesPerSender: { perSecond: 1, burst: 10 } }));
    expect(spree(a, "alice")).toBe(1);
    // It fills at the new rate, to the new burst.
    clock.t += 4_000;
    expect(spree(a, "alice")).toBe(4);
    clock.t += 60_000;
    expect(spree(a, "alice")).toBe(10);
    // carol has 10 by now: the lower burst cuts them, and the higher one after it gives none back.
    a.replace(alone({ writesPerSender: { perSecond: 0.001, burst: 1 } }));
    a.replace(alone({ writesPerSender: slow }));
    expect(spree(a, "carol")).toBe(1);
  });

  test("the time before the change counts at the old rate", () => {
    const clock = { t: 0 };
    const a = only({ writesPerSender: { perSecond: 1, burst: 5 } }, clock);
    expect(spree(a, "alice")).toBe(5);
    clock.t += 2_000;
    a.replace(alone({ writesPerSender: { perSecond: 100, burst: 5 } }));
    expect(spree(a, "alice")).toBe(2);
    expect(a.admit(request())).toEqual({ retry_after_ms: 10, limit: "writes_per_sender" });
  });

  test("off and on again refills no bucket, however long it was off", () => {
    const clock = { t: 0 };
    const limits = { writesPerSender: slow, writesPerBoard: { perSecond: 0.001, burst: 4 }, createsPerHour: 2, readsPerAgent: slow, cascades: slow };
    const a = only(limits, clock);
    const pacer = a.pacer(BOARD);
    const read = () => a.read(BOARD, "alice") === undefined;
    const create = () => commit(a, request({ sender: "dora", kind: "card.create" }))?.limit;
    expect([create(), create(), create()]).toEqual([undefined, undefined, "creates_per_hour"]);
    expect(spree(a, "alice")).toBe(2);
    expect([read(), read(), read(), read()]).toEqual([true, true, true, false]);
    for (let i = 0; i < 3; i++) pacer.took();
    expect(pacer.wait()).toBeGreaterThan(0);

    a.replace(alone({}));
    expect(spree(a, "alice")).toBe(50);
    for (let i = 0; i < 9; i++) expect([read(), create(), pacer.wait()]).toEqual([true, undefined, 0]);
    pacer.took();
    clock.t += 3_600_000;

    a.replace(alone(limits));
    expect(create()).toBe("creates_per_hour");
    // The board's 4 were gone too, by 2 from dora and 2 from alice.
    expect(commit(a, request())?.limit).toBe("writes_per_board");
    expect(read()).toBe(false);
    expect(pacer.wait()).toBe(1_000_000);
    // From here on they fill again.
    clock.t += 1_000_000;
    expect([read(), read()]).toEqual([true, false]);
    expect(pacer.wait()).toBe(0);
  });

  test("writes made while a limit is off spend none of what is left", () => {
    const a = only({ writesPerSender: slow, writesPerBoard: { perSecond: 0.001, burst: 4 } }, { t: 0 });
    expect(commit(a, request())).toBeUndefined();
    a.replace(alone({}));
    expect(spree(a, "alice")).toBe(50);
    // The board has 3 left, whoever writes.
    a.replace(alone({ writesPerBoard: { perSecond: 0.001, burst: 4 } }));
    expect(["bob", "carol", "dora"].map((sender) => commit(a, request({ sender })))).toEqual([undefined, undefined, undefined]);
    expect(commit(a, request({ sender: "erin" }))?.limit).toBe("writes_per_board");
    // Alice has 2 left.
    a.replace(alone({ writesPerSender: slow }));
    expect(spree(a, "alice")).toBe(2);
  });

  test("a limit that was off from the start begins with its burst", () => {
    const a = only({}, { t: 0 });
    expect(spree(a, "alice")).toBe(50);
    a.replace(alone({ writesPerSender: slow }));
    expect(spree(a, "alice")).toBe(3);
  });

  test("a pacer handed out before follows the new batch and rate", () => {
    const clock = { t: 0 };
    const a = only({ cascades: { perSecond: 1, burst: 1 }, cascadeBatch: 5 }, clock);
    const p = a.pacer(BOARD);
    p.took();
    expect([p.batch, p.wait()]).toEqual([5, 1_000]);
    a.replace(alone({ cascades: { perSecond: 100, burst: 1 }, cascadeBatch: 2 }));
    expect([p.batch, p.wait()]).toEqual([2, 10]);
  });

  test("a write admitted before the change is still paid for by the board's bucket", () => {
    const a = only({ writesPerBoard: slow }, { t: 0 });
    expect(a.admit(request())).toBeUndefined();
    a.replace(alone({ writesPerBoard: { perSecond: 0.001, burst: 2 } }));
    a.finish(true);
    expect(spree(a, "alice")).toBe(1);
  });
});

describe("Buckets", () => {
  test("stay bounded when every bucket is busy, keeping the most recently used", () => {
    const buckets = new Buckets({ perSecond: 1, burst: 2 });
    // PRUNE_AT keys, each partly spent: none is full, so none is idle.
    for (let i = 0; i < PRUNE_AT; i++) buckets.get(`k${i}`, 0).take(0);
    // k0 is used again, so it is now the most recently used.
    buckets.get("k0", 0).take(0);
    expect(buckets.size).toBe(PRUNE_AT);

    buckets.get("new", 0);
    expect(buckets.size).toBe(PRUNE_TO + 1);
    // k0 kept its spent bucket; the least recently used were dropped.
    expect(buckets.get("k0", 0).wait(0)).toBe(1_000);
    expect(buckets.size).toBe(PRUNE_TO + 1);
    buckets.get("k1", 0);
    expect(buckets.size).toBe(PRUNE_TO + 2);
  });
});
