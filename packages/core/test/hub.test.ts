// The wake hub's partyline v1 rules, on bun:sqlite with fake sockets: Hello,
// replay, Reset, retention, and one audience per channel.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { Store } from "../src/board";
import type { SqlValue } from "../src/index";
import { Metrics } from "../src/metrics";
import { Hub, parseCursor, REPLAY_BUDGET, RETAIN_EVENTS, RETAIN_MS, type HubSocket } from "../src/hub";

type Frame = { t: string; [k: string]: unknown };

function store(db = new Database(":memory:")): Store {
  return {
    sql: (statement, params) => db.query(statement).values(...params) as SqlValue[][],
    transaction: (fn) => db.transaction(fn)(),
  };
}

class FakeSocket implements HubSocket {
  frames: Frame[] = [];
  send(message: string) {
    this.frames.push(JSON.parse(message) as Frame);
  }
}

function setup(now = () => 1_000) {
  const sockets = new Map<string, FakeSocket[]>();
  const hub = new Hub(store(), (channel) => sockets.get(channel) ?? [], { now });
  const connect = (channel: string, cursor?: string) => {
    const s = new FakeSocket();
    hub.open(s, channel, cursor === undefined ? undefined : parseCursor(cursor));
    sockets.set(channel, [...(sockets.get(channel) ?? []), s]);
    return s;
  };
  return { hub, connect };
}

describe("partyline hub", () => {
  test("cursors parse as epoch.seq within 2^53, and nothing else", () => {
    expect(parseCursor("4503599627370495.12")).toEqual({ epoch: 4503599627370495, seq: 12 });
    expect(parseCursor("1.0")).toEqual({ epoch: 1, seq: 0 });
    for (const bad of ["0.1", "1", "1.", ".1", "1.-1", "01.1", "1.01", "9007199254740992.1", "1.9007199254740992", "a.b", "1.2.3"]) {
      expect(parseCursor(bad)).toBeUndefined();
    }
  });

  test("Hello first, live events after, and no replay without a cursor", () => {
    const { hub, connect } = setup();
    hub.publish("bob", { kind: "message", dseq: 1 });
    const s = connect("bob");
    expect(s.frames).toHaveLength(1);
    const hello = s.frames[0]!;
    expect(hello).toMatchObject({ t: "hello", v: 1, mode: "log" });
    const head = parseCursor(hello.head as string)!;
    expect(head.seq).toBe(1);
    expect(head.epoch).toBeGreaterThanOrEqual(1);
    expect(head.epoch).toBeLessThan(2 ** 53);

    hub.publish("bob", { kind: "message", dseq: 2 });
    expect(s.frames[1]).toEqual({ t: "event", seq: 2, event: { kind: "message", dseq: 2 } });
  });

  test("one audience per channel: an agent's socket gets only its own events", () => {
    const { hub, connect } = setup();
    const bob = connect("bob");
    const alice = connect("alice");
    expect(hub.publish("bob", { n: 1 })).toBe(1);
    expect(hub.publish("alice", { n: 1 })).toBe(1);
    expect(hub.publish("bob", { n: 2 })).toBe(2);
    expect(bob.frames.slice(1).map((f) => f.seq)).toEqual([1, 2]);
    expect(alice.frames.slice(1).map((f) => f.seq)).toEqual([1]);
  });

  test("a cursor behind the head replays every missed event, in order, then goes live", () => {
    const { hub, connect } = setup();
    const epoch = hub.head("bob").epoch;
    for (let i = 1; i <= 5; i++) hub.publish("bob", { i });
    const s = connect("bob", `${epoch}.2`);
    expect(s.frames.map((f) => f.t)).toEqual(["hello", "event", "event", "event"]);
    expect(s.frames.slice(1).map((f) => f.seq)).toEqual([3, 4, 5]);
    expect(s.frames[1]).toEqual({ t: "event", seq: 3, event: { i: 3 } });

    // At the head: Hello and nothing else.
    expect(connect("bob", `${epoch}.5`).frames.map((f) => f.t)).toEqual(["hello"]);
  });

  test("Reset for another epoch, a cursor ahead of the head, or a gap too large to replay", () => {
    const { hub, connect } = setup();
    const { epoch } = hub.head("bob");
    for (let i = 1; i <= 3; i++) hub.publish("bob", { i });
    const other = epoch === 1 ? 2 : epoch - 1;
    for (const cursor of [`${other}.1`, `${epoch}.4`]) {
      const s = connect("bob", cursor);
      expect(s.frames).toEqual([
        { t: "hello", v: 1, mode: "log", head: `${epoch}.3` },
        { t: "reset", head: `${epoch}.3` },
      ]);
    }

    for (let i = 0; i < REPLAY_BUDGET; i++) hub.publish("bob", { i });
    // REPLAY_BUDGET + 3 events behind: more than one replay may carry.
    expect(connect("bob", `${epoch}.0`).frames.map((f) => f.t)).toEqual(["hello", "reset"]);
    // Exactly the budget behind still replays.
    const s = connect("bob", `${epoch}.3`);
    expect(s.frames).toHaveLength(1 + REPLAY_BUDGET);
  });

  test("retention keeps the last RETAIN_EVENTS events; an older cursor gets Reset", () => {
    const { hub, connect } = setup();
    const { epoch } = hub.head("bob");
    for (let i = 0; i < RETAIN_EVENTS + 10; i++) hub.publish("bob", { i });
    // The first ten were trimmed, so seq 10 is the oldest cursor that still replays whole.
    expect(connect("bob", `${epoch}.9`).frames.map((f) => f.t)).toEqual(["hello", "reset"]);
    expect(connect("bob", `${epoch}.10`).frames).toHaveLength(1 + RETAIN_EVENTS);
  });

  test("events older than the retention window are trimmed on the next publish", () => {
    let now = 1_000;
    const { hub, connect } = setup(() => now);
    const { epoch } = hub.head("bob");
    hub.publish("bob", { i: 1 });
    hub.publish("bob", { i: 2 });
    now += RETAIN_MS + 1;
    hub.publish("bob", { i: 3 });
    expect(connect("bob", `${epoch}.0`).frames.map((f) => f.t)).toEqual(["hello", "reset"]);
    expect(connect("bob", `${epoch}.2`).frames.map((f) => f.seq)).toEqual([undefined, 3]);
  });

  test("the log and its epoch survive a new hub over the same store", () => {
    const db = new Database(":memory:");
    const first = new Hub(store(db), () => []);
    const { epoch } = first.head("bob");
    first.publish("bob", { i: 1 });
    const second = new Hub(store(db), () => []);
    expect(second.head("bob")).toEqual({ epoch, seq: 1 });
    const s = new FakeSocket();
    second.open(s, "bob", { epoch, seq: 0 });
    expect(s.frames[1]).toEqual({ t: "event", seq: 1, event: { i: 1 } });
  });

  test("publish refuses to run inside an open transaction; append then deliver after commit", () => {
    const db = new Database(":memory:");
    const sock = new FakeSocket();
    const hub = new Hub(store(db), () => [sock], { inTransaction: () => db.inTransaction });
    expect(() => db.transaction(() => hub.publish("bob", { i: 1 }))()).toThrow(/inside a transaction/);
    expect(sock.frames).toEqual([]);
    // The host's way: append inside the transaction, deliver after commit.
    let frame = "";
    db.transaction(() => {
      frame = hub.append("bob", { i: 2 }).frame;
      expect(sock.frames).toEqual([]);
    })();
    expect(sock.frames).toEqual([]);
    hub.deliver("bob", frame);
    expect(sock.frames).toEqual([{ t: "event", seq: 1, event: { i: 2 } }]);
  });

  test("an event counts as published when it is delivered, never when its write rolls back", () => {
    const db = new Database(":memory:");
    const metrics = new Metrics();
    const hub = new Hub(store(db), () => [], { metrics });
    expect(() =>
      db.transaction(() => {
        hub.append("bob", { i: 1 });
        throw new Error("the write failed");
      })(),
    ).toThrow(/write failed/);
    expect(metrics.wakePublished.get({})).toBe(0);
    let frame = "";
    db.transaction(() => {
      frame = hub.append("bob", { i: 2 }).frame;
    })();
    expect(metrics.wakePublished.get({})).toBe(0);
    hub.deliver("bob", frame);
    expect(metrics.wakePublished.get({})).toBe(1);
  });

  test("a socket that throws on send is reported; the others still get the event", () => {
    const errors: unknown[] = [];
    const good = new FakeSocket();
    const bad: HubSocket = {
      send() {
        throw new Error("closing");
      },
    };
    const hub = new Hub(store(), () => [bad, good], { onError: (e) => errors.push(e) });
    expect(hub.publish("bob", { i: 1 })).toBe(1);
    expect(good.frames).toEqual([{ t: "event", seq: 1, event: { i: 1 } }]);
    expect(errors).toHaveLength(1);
  });
});
