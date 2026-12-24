// Smoke test: the wasm core driven from Bun against bun:sqlite.
// Build the module first:
//   cargo build -p caravanserai-core-wasm --target wasm32-unknown-unknown --release

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { Pacer } from "../src/admission";
import { BunBoard, type Committed } from "../src/bun";
import { DRAIN_BATCH } from "../src/board";
import { Core } from "../src/index";

const WASM = new URL(
  "../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm",
  import.meta.url,
);
const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const T0 = 1_797_000_000_000;
const present = existsSync(WASM);

if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

function env(messageId: string, kind: string, extra: Record<string, unknown>, payload: unknown) {
  return { v: 1, board: BOARD, message_id: messageId, kind, payload, ...extra };
}

async function board(edges: [string, string, string][], clock?: () => number) {
  const core = await Core.load(readFileSync(WASM));
  const db = new Database(":memory:");
  let now = T0;
  const allowed = new Set(edges.map((e) => e.join("\u0000")));
  const committed: Committed[] = [];
  const b = new BunBoard(core, db, {
    now: clock ?? (() => now),
    edge: (s, r, a) => allowed.has([s, r, a].join("\u0000")),
    admit: () => undefined,
    approve: () => ({ approval: "allow" }),
  }, { onCommit: (c) => committed.push(c) });
  const seed = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const opened = core.call({ sql: () => [], now: () => now, edge: () => false, admit: () => undefined, approve: () => ({ approval: "deny" }) }, {
    op: "open",
    board: BOARD,
    seed,
  });
  expect(opened).toHaveProperty("ok.key");
  expect(b.init()).toEqual({ ok: {} });
  return { b, db, committed, advance: (ms: number) => (now += ms) };
}

describe.skipIf(!present)("wasm core under bun:sqlite", () => {
  test("message, inbox, ack, duplicate, refusal rollback", async () => {
    const { b, db } = await board([["alice", "bob", "message"]]);
    const m = env("m1", "message", { recipient: "bob" }, { text: "hi" });

    const sent = b.send("alice", m) as { ok: { receipt: string; seq: number } };
    expect(sent.ok.seq).toBe(1);
    const receipt = JSON.parse(sent.ok.receipt);
    expect(receipt.prev).toBe(`sha256:${"0".repeat(64)}`);

    expect(b.send("alice", m)).toEqual({ duplicate: sent.ok.receipt });

    // bob has no edge back to alice: refused, and nothing is written.
    const before = db.query("SELECT COUNT(*) FROM messages").values()[0]![0];
    const refused = b.send("bob", env("m2", "message", { recipient: "alice" }, { text: "no" })) as {
      error: string;
      status: number;
    };
    expect(refused).toMatchObject({ error: "no_edge", status: 403 });
    expect(db.query("SELECT COUNT(*) FROM messages").values()[0]![0]).toBe(before);

    const inbox = b.read({ op: "inbox", agent: "bob" }) as {
      ok: { epoch: string; items: { dseq: number; envelope: { message_id: string } }[] };
    };
    expect(inbox.ok.items.map((i) => i.envelope.message_id)).toEqual(["m1"]);
    const through = inbox.ok.items[0]!.dseq;
    expect(b.write({ op: "ack", agent: "bob", epoch: inbox.ok.epoch, through })).toMatchObject({ ok: { cursor: through } });
    expect((b.read({ op: "inbox", agent: "bob" }) as { ok: { items: unknown[] } }).ok.items).toEqual([]);
  });

  test("card claim, lease expiry first, reclaim", async () => {
    const actions = ["card.create", "card.claim", "card.heartbeat", "card.transition"];
    const edges = ["alice", "bob"].flatMap((a) => actions.map((k) => [a, "@board", k] as [string, string, string]));
    const { b, advance } = await board(edges);
    const card = (id: string, extra: Record<string, unknown> = {}) => ({ card: { id, ...extra }, recipient: "@board" });

    expect(b.send("alice", env("c", "card.create", card("T1"), { title: "build" }))).toHaveProperty("ok");
    expect(b.read({ op: "ready", agent: "bob" })).toHaveProperty("ok");

    const claim = b.send("bob", env("k1", "card.claim", card("T1", { generation: 1 }), { lease_ms: 60_000 })) as {
      ok: { receipt: string };
    };
    expect(JSON.parse(claim.ok.receipt).card).toMatchObject({ id: "T1", generation: 2, lease_epoch: 1 });
    expect(b.read({ op: "next_expiry" })).toEqual({ ok: { at: T0 + 60_000, card: "T1" } });

    advance(60_001);
    // alice reclaims; the shell expires bob's lease in its own write first.
    const reclaim = b.send("alice", env("k2", "card.claim", card("T1", { generation: 3 }), { lease_ms: 60_000 })) as {
      ok: { receipt: string; seq: number };
    };
    expect(JSON.parse(reclaim.ok.receipt).card).toMatchObject({ id: "T1", lease_epoch: 2 });
  });

  test("a failed host call rolls the write back", async () => {
    let broken = false;
    const { b, db } = await board([["alice", "bob", "message"]], () => {
      if (broken) throw new Error("clock unavailable");
      return T0;
    });
    broken = true;
    const res = b.send("alice", env("m1", "message", { recipient: "bob" }, {}));
    expect(res).toEqual({ host_error: "clock unavailable" });
    expect(db.query("SELECT COUNT(*) FROM messages").values()[0]![0]).toBe(0);
  });

  test("parsed envelopes are checked before serialization; raw text keeps its own depth", async () => {
    const { b, db } = await board([["alice", "bob", "message"]]);
    for (const bad of [{ x: Number.NaN }, { x: undefined }, { x: [1, , 2] }]) {
      expect(b.send("alice", env("m1", "message", { recipient: "bob" }, bad))).toMatchObject({
        error: "not_plain_json",
        status: 400,
      });
    }
    expect(db.query("SELECT COUNT(*) FROM messages").values()[0]![0]).toBe(0);

    // Raw text: duplicate names are still caught by the core.
    const dup = `{"v":1,"v":1,"board":"${BOARD}","message_id":"d","recipient":"bob","kind":"message","payload":{}}`;
    expect(b.send("alice", dup)).toMatchObject({ error: "not_plain_json", details: { reason: "duplicate_name" } });

    // An envelope at the depth limit (32: envelope, payload, 30 arrays) is
    // accepted: the request wrapper does not count against it.
    let deep: unknown = 0;
    for (let i = 0; i < 30; i++) deep = [deep];
    expect(b.send("alice", env("deep", "message", { recipient: "bob" }, { x: deep }))).toHaveProperty("ok");
    // One level more is refused.
    expect(b.send("alice", env("deeper", "message", { recipient: "bob" }, { x: [deep] }))).toMatchObject({
      error: "not_plain_json",
      details: { reason: "too_deep" },
    });
  });

  test("onCommit sees the shell's own expiry writes", async () => {
    const actions = ["card.create", "card.claim"];
    const edges = ["alice", "bob"].flatMap((a) => actions.map((k) => [a, "@board", k] as [string, string, string]));
    const { b, committed, advance } = await board(edges);
    const card = (id: string, extra: Record<string, unknown> = {}) => ({ card: { id, ...extra }, recipient: "@board" });
    b.send("alice", env("c", "card.create", card("T1"), { title: "t" }));
    b.send("bob", env("k1", "card.claim", card("T1", { generation: 1 }), { lease_ms: 1000 }));
    advance(1000);
    committed.length = 0;
    b.send("alice", env("k2", "card.claim", card("T1", { generation: 3 }), {}));
    // The expiry and the claim each committed, and both reported.
    const ids = committed.map((c) => JSON.parse(c.receipt).message_id as string);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toStartWith("board.expire.");
    expect(ids[1]).toBe("k2");
    expect(committed[0]!.wake.length).toBeGreaterThan(0);
  });

  test("a clock reply without an integer now rolls the write back", async () => {
    let bad = false;
    const { b, db } = await board([["alice", "bob", "message"]], () => (bad ? (Number.NaN as number) : T0));
    bad = true;
    expect(b.send("alice", env("m1", "message", { recipient: "bob" }, {}))).toEqual({
      host_error: "host sent no integer now",
    });
    expect(db.query("SELECT COUNT(*) FROM messages").values()[0]![0]).toBe(0);
  });

  test("a failed expiry or cascade is reported, not swallowed", async () => {
    const actions = ["card.create", "card.claim", "card.transition"];
    const edges = ["alice", "bob"].flatMap((a) => actions.map((k) => [a, "@board", k] as [string, string, string]));
    const { b, advance } = await board(edges);
    const card = (id: string, extra: Record<string, unknown> = {}) => ({ card: { id, ...extra }, recipient: "@board" });
    // Fail every write of one op, as a broken store would.
    let failOp = "";
    const write = b.write.bind(b);
    b.write = (req) => (req.op === failOp ? { host_error: `${failOp} failed` } : write(req));

    // Expiry: the claim meets a lapsed lease, the expiry fails, the send says so.
    b.send("alice", env("c", "card.create", card("T1"), { title: "t" }));
    b.send("bob", env("k1", "card.claim", card("T1", { generation: 1 }), { lease_ms: 1000 }));
    advance(1000);
    failOp = "expire";
    expect(b.send("alice", env("k2", "card.claim", card("T1", { generation: 3 }), {}))).toEqual({
      host_error: "expire failed",
    });

    // Cascade: P fails, D (cancel on failure) is queued; the cascade fails.
    failOp = "";
    b.send("alice", env("p", "card.create", card("P"), { title: "p" }));
    b.send("alice", env("d", "card.create", card("D"), { title: "d", prerequisites: [{ card: "P", on_failure: "cancel" }] }));
    b.send("bob", env("kp", "card.claim", card("P", { generation: 1 }), {}));
    failOp = "cascade_next";
    const failed = b.send("bob", env("fp", "card.transition", card("P", { generation: 2, lease_epoch: 1 }), { to: "failed" }));
    expect(failed).toHaveProperty("ok");
    expect(failed).toMatchObject({ cascade_error: { host_error: "cascade_next failed" } });
    // It stayed queued: the next drain cancels D.
    failOp = "";
    expect(b.drain()).toEqual({ drained: 1 });
  });

  test("a send drains at most one batch of cascades; the rest wait for the next drain", async () => {
    const actions = ["card.create", "card.claim", "card.transition"];
    const edges = ["alice", "bob"].flatMap((a) => actions.map((k) => [a, "@board", k] as [string, string, string]));
    const { b } = await board(edges);
    const card = (id: string, extra: Record<string, unknown> = {}) => ({ card: { id, ...extra }, recipient: "@board" });
    // P fails: each of its 200 dependents is canceled by its own cascade.
    b.send("alice", env("p", "card.create", card("P"), { title: "p" }));
    for (let i = 0; i < 200; i++) {
      b.send("alice", env(`d${i}`, "card.create", card(`D${i}`), { title: "d", prerequisites: [{ card: "P", on_failure: "cancel" }] }));
    }
    b.send("bob", env("kp", "card.claim", card("P", { generation: 1 }), {}));
    const failed = b.send("bob", env("fp", "card.transition", card("P", { generation: 2, lease_epoch: 1 }), { to: "failed" }));
    expect(failed).toMatchObject({ ok: expect.anything(), cascades_pending: true });
    expect(b.drain(10)).toEqual({ drained: 10, more: true });
    // A drain that stops at its limit with the queue empty reports no more.
    expect(b.drain(200 - DRAIN_BATCH - 10)).toEqual({ drained: 200 - DRAIN_BATCH - 10 });
    expect(b.drain()).toEqual({ drained: 0 });
  });

  test("a drain drops queued entries whose card has ended in several short steps", async () => {
    const actions = ["card.create", "card.transition"];
    const { b } = await board(actions.map((k) => ["alice", "@board", k] as [string, string, string]));
    const card = (id: string, extra: Record<string, unknown> = {}) => ({ card: { id, ...extra }, recipient: "@board" });
    const both = ["P", "Q"].map((id) => ({ card: id, on_failure: "cancel" }));
    for (const id of ["P", "Q"]) b.send("alice", env(id, "card.create", card(id), { title: id }));
    for (let i = 0; i < 150; i++) b.send("alice", env(`d${i}`, "card.create", card(`D${i}`), { title: "d", prerequisites: both }));
    const cancel = (id: string) => b.send("alice", env(`x${id}`, "card.transition", card(id, { generation: 1 }), { to: "canceled" }));
    cancel("P");
    expect(b.drain()).toEqual({ drained: 150 - DRAIN_BATCH });

    // Q queues the same 150 cards, all canceled by now.
    const steps: unknown[] = [];
    const write = b.write.bind(b);
    b.write = (req) => {
      const res = write(req);
      if (req.op === "cascade_next") steps.push(res.ok);
      return res;
    };
    const res = cancel("Q");
    expect(res).toHaveProperty("ok");
    expect(res).not.toHaveProperty("cascades_pending");
    expect(steps).toEqual([{ dropped: true }, null]);
  });

  /** A board with `n` queued entries, each for a card that has already ended. */
  async function finishedQueue(n: number) {
    const actions = ["card.create", "card.transition"];
    const { b, db } = await board(actions.map((k) => ["alice", "@board", k] as [string, string, string]));
    const card = (id: string, extra: Record<string, unknown> = {}) => ({ card: { id, ...extra }, recipient: "@board" });
    const both = ["P", "Q"].map((id) => ({ card: id, on_failure: "cancel" }));
    for (const id of ["P", "Q"]) b.send("alice", env(id, "card.create", card(id), { title: id }));
    for (let i = 0; i < n; i++) b.send("alice", env(`d${i}`, "card.create", card(`D${i}`), { title: "d", prerequisites: both }));
    const cancel = (id: string) => b.send("alice", env(`x${id}`, "card.transition", card(id, { generation: 1 }), { to: "canceled" }));
    cancel("P");
    b.drain();
    // Q queues the same cards again. Its own send drains nothing.
    const paced = b.drainPaced;
    b.drainPaced = () => ({ drained: 0, more: true });
    expect(cancel("Q")).toHaveProperty("ok");
    b.drainPaced = paced;
    const queued = () => db.query("SELECT COUNT(*) FROM cascade_queue").values()[0]![0];
    expect(queued()).toBe(n);
    return { b, queued };
  }

  test("a step that only drops finished entries counts toward a drain's limit", async () => {
    const { b, queued } = await finishedQueue(250);
    expect(b.drain(1)).toEqual({ drained: 0, more: true });
    // One step drops at most 100 entries.
    expect(queued()).toBe(150);
  });

  test("dropping finished entries costs the pacer nothing", async () => {
    const { b, queued } = await finishedQueue(250);
    let took = 0;
    const pacer: Pacer = { wait: () => 0, took: () => void took++, batch: DRAIN_BATCH };
    expect(b.drain(10, pacer)).toEqual({ drained: 0 });
    expect(queued()).toBe(0);
    expect(took).toBe(0);
  });

  test("a send whose cascades fill exactly one batch reports none pending", async () => {
    const actions = ["card.create", "card.claim", "card.transition"];
    const edges = ["alice", "bob"].flatMap((a) => actions.map((k) => [a, "@board", k] as [string, string, string]));
    const { b } = await board(edges);
    const card = (id: string, extra: Record<string, unknown> = {}) => ({ card: { id, ...extra }, recipient: "@board" });
    b.send("alice", env("p", "card.create", card("P"), { title: "p" }));
    for (let i = 0; i < DRAIN_BATCH; i++) {
      b.send("alice", env(`d${i}`, "card.create", card(`D${i}`), { title: "d", prerequisites: [{ card: "P", on_failure: "cancel" }] }));
    }
    b.send("bob", env("kp", "card.claim", card("P", { generation: 1 }), {}));
    const failed = b.send("bob", env("fp", "card.transition", card("P", { generation: 2, lease_epoch: 1 }), { to: "failed" }));
    expect(failed).toMatchObject({ ok: expect.anything() });
    expect(failed).not.toHaveProperty("cascades_pending");
    expect(b.drain()).toEqual({ drained: 0 });
  });

  test("a cascade that throws after a committed send still returns the receipt", async () => {
    const actions = ["card.create", "card.claim", "card.transition"];
    const edges = ["alice", "bob"].flatMap((a) => actions.map((k) => [a, "@board", k] as [string, string, string]));
    const { b } = await board(edges);
    const card = (id: string, extra: Record<string, unknown> = {}) => ({ card: { id, ...extra }, recipient: "@board" });
    b.send("alice", env("p", "card.create", card("P"), { title: "p" }));
    b.send("alice", env("d", "card.create", card("D"), { title: "d", prerequisites: [{ card: "P", on_failure: "cancel" }] }));
    b.send("bob", env("kp", "card.claim", card("P", { generation: 1 }), {}));
    // A store or core fault that throws rather than answering host_error.
    const write = b.write.bind(b);
    b.write = (req) => {
      if (req.op === "cascade_next") throw new Error("store went away");
      return write(req);
    };
    const failed = b.send("bob", env("fp", "card.transition", card("P", { generation: 2, lease_epoch: 1 }), { to: "failed" }));
    expect(failed).toMatchObject({ ok: { receipt: expect.any(String) }, cascade_error: { host_error: "store went away" } });
    // The cascade stayed queued: once the store is back, D is canceled.
    b.write = write;
    expect(b.drain()).toEqual({ drained: 1 });
  });

  test("an expire-first that never settles is a host_error, not a throw", async () => {
    const { b } = await board([]);
    // A core that keeps asking for the same expiry, as a bug would.
    const write = b.write.bind(b);
    let expiries = 0;
    b.write = (req) => {
      if (req.op === "send") return { expire_first: "T1" };
      if (req.op === "expire") return (expiries++, { ok: null });
      return write(req);
    };
    expect(b.send("alice", env("m", "message", { recipient: "bob" }, {}))).toEqual({
      host_error: "expire-first did not settle after 8 expiries",
    });
    expect(expiries).toBe(8);
  });

  test("a throwing onCommit does not turn a committed write into a failure", async () => {
    const core = await Core.load(readFileSync(WASM));
    const db = new Database(":memory:");
    const seen: unknown[] = [];
    const b = new BunBoard(
      core,
      db,
      {
        now: () => T0,
        edge: (s, r, a) => s === "alice" && r === "bob" && a === "message",
        admit: () => undefined,
        approve: () => ({ approval: "allow" }),
      },
      {
        onCommit: () => {
          throw new Error("webhook down");
        },
        onCommitError: (e) => {
          seen.push(e);
          throw new Error("logger down too");
        },
      },
    );
    const seed = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    core.call({ sql: () => [], now: () => T0, edge: () => false, admit: () => undefined, approve: () => ({ approval: "deny" }) }, {
      op: "open",
      board: BOARD,
      seed,
    });
    b.init();
    expect(b.send("alice", env("m1", "message", { recipient: "bob" }, {}))).toHaveProperty("ok");
    expect(seen).toHaveLength(1);
    expect(db.query("SELECT COUNT(*) FROM messages").values()[0]![0]).toBe(1);
  });

  test("a malformed admission reply fails the write instead of admitting it", async () => {
    const core = await Core.load(readFileSync(WASM));
    const db = new Database(":memory:");
    const b = new BunBoard(core, db, {
      now: () => T0,
      edge: () => true,
      admit: () => Number.NaN, // serializes as retry_after_ms: null
      approve: () => ({ approval: "allow" }),
    });
    const seed = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    core.call({ sql: () => [], now: () => T0, edge: () => false, admit: () => undefined, approve: () => ({ approval: "deny" }) }, {
      op: "open",
      board: BOARD,
      seed,
    });
    b.init();
    expect(b.send("alice", env("m1", "message", { recipient: "bob" }, {}))).toEqual({
      host_error: "host sent a malformed retry_after_ms",
    });
    expect(db.query("SELECT COUNT(*) FROM messages").values()[0]![0]).toBe(0);
  });
});
