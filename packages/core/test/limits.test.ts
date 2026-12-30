// Admission limits end to end on the Bun host and the real core: the facts
// the core gathers reach the policy, and the host applies the limits it
// owns (reads, wake streams, cascade pacing). Needs the release wasm build
// (see smoke.test.ts).

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Admission, type Limits } from "../src/admission";
import type { Policy } from "../src/bun";
import { BoardHost, type Timers, type WakeSocket } from "../src/host";
import { callTool } from "../src/tools";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const T0 = 1_797_000_000_000;
/** The one machine that peer policy lets speak for any agent. */
const LAPTOP = `ed25519:${"A".repeat(43)}`;
const KINDS = ["card.create", "card.claim", "card.heartbeat", "card.transition"];

type Json = Record<string, unknown>;

function fakeTime() {
  let now = T0;
  let id = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = {
    set(fn, ms) {
      pending.set(++id, { at: now + ms, fn });
      return id;
    },
    clear(h) {
      pending.delete(h as number);
    },
  };
  return {
    now: () => now,
    timers,
    async advance(ms: number) {
      now += ms;
      for (const [k, p] of [...pending]) {
        if (p.at <= now) {
          pending.delete(k);
          p.fn();
        }
      }
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

const dirs: string[] = [];
const hosts: BoardHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "caravanserai-limits-"));
  dirs.push(dir);
  return dir;
}

async function start(limits: Partial<Limits>, dir = tempDir()) {
  const time = fakeTime();
  const host = await BoardHost.start({
    dir,
    wasm: readFileSync(WASM),
    policy: (): Policy => {
      const admission = new Admission(limits, time.now);
      return {
        now: time.now,
        edge: (s, r, a) => (r === "@board" ? KINDS.includes(a) : a === "message" || (a === "assign" && s === "alice")),
        admit: (request) => admission.admit(request),
        approve: () => ({ approval: "allow" }),
        peer: (machine) => machine === LAPTOP,
        admission,
      };
    },
    timers: time.timers,
    onError: (e) => {
      throw e;
    },
  });
  hosts.push(host);
  const { board } = await host.create();
  return { host, board, time, dir };
}

const cardEnv = (board: string, id: string, kind: string, card: Json, payload: Json = {}) => ({
  v: 1,
  board,
  message_id: id,
  kind,
  recipient: "@board",
  card,
  payload,
});

describe.skipIf(!present)("admission limits on the Bun host", () => {
  test("heartbeats are spaced by a tenth of the lease, and a retried one still gets its receipt", async () => {
    const { host, board, time } = await start({});
    expect(await host.send("alice", cardEnv(board, "c0", "card.create", { id: "T1" }, { title: "t" }))).toHaveProperty("ok");
    expect(await host.send("bob", cardEnv(board, "c1", "card.claim", { id: "T1", generation: 1 }, { lease_ms: 60_000 }))).toHaveProperty("ok");

    const hb = (id: string) => cardEnv(board, id, "card.heartbeat", { id: "T1", lease_epoch: 1 }, { lease_ms: 60_000 });
    await time.advance(1_000);
    expect(await host.send("bob", hb("h1"))).toMatchObject({
      error: "rate_limited",
      details: { retry_after_ms: 5_000, limit: "heartbeat" },
      status: 429,
    });
    await time.advance(5_000);
    const first = await host.send("bob", hb("h1"));
    expect(first).toHaveProperty("ok.seq", 3);
    // The next one is limited again, but the same envelope resent is a
    // duplicate: the duplicate check runs before admission.
    expect(await host.send("bob", hb("h2"))).toMatchObject({ error: "rate_limited", details: { limit: "heartbeat" } });
    expect(await host.send("bob", hb("h1"))).toEqual({ duplicate: (first as { ok: { receipt: string } }).ok.receipt });
  });

  test("a hosted board caps the lease a claim asks for", async () => {
    const { host, board } = await start({ leaseMsMax: 1_800_000 });
    await host.send("alice", cardEnv(board, "c0", "card.create", { id: "T1" }, { title: "t" }));
    expect(await host.send("bob", cardEnv(board, "c1", "card.claim", { id: "T1", generation: 1 }, { lease_ms: 3_600_000 }))).toMatchObject({
      error: "rate_limited",
      details: { limit: "lease_ms" },
    });
    expect(await host.send("bob", cardEnv(board, "c2", "card.claim", { id: "T1", generation: 1 }, { lease_ms: 1_800_000 }))).toHaveProperty("ok");
  });

  test("the board-wide limit counts committed writes from every sender, and no refused ones", async () => {
    const { host, board, time } = await start({ writesPerBoard: { perSecond: 1, burst: 2 } });
    const message = (id: string) => ({ v: 1, board, message_id: id, kind: "message", recipient: "bob", payload: {} });
    // No assign edge: each passes admission, then the edge check refuses it,
    // so it spends mallory's tokens but not the board's.
    for (let i = 0; i < 3; i++) {
      const assign = { v: 1, board, message_id: `x${i}`, kind: "assign", recipient: "bob", payload: { task: "t" } };
      expect(await host.send("mallory", assign)).toMatchObject({ error: "no_edge" });
    }
    expect(await host.send("alice", message("m1"))).toHaveProperty("ok");
    expect(await host.send("carol", message("m2"))).toHaveProperty("ok");
    expect(await host.send("dave", message("m3"))).toMatchObject({ error: "rate_limited", details: { limit: "writes_per_board" } });
    await time.advance(1_000);
    expect(await host.send("dave", message("m3"))).toHaveProperty("ok");
  });

  test("a full board takes the result that closes an assign, but no progress or message on it", async () => {
    const { host, board } = await start({ storedBytes: 2_000 });
    const agents = (id: string, kind: string, extra: Json) => ({ v: 1, board, message_id: id, kind, payload: {}, ...extra });
    expect(await host.send("alice", agents("a1", "assign", { recipient: "bob", payload: { task: "x".repeat(1_800) } }))).toHaveProperty("ok");
    const reply = { recipient: "alice", reply_to: "a1" };
    for (const kind of ["progress", "message"]) {
      expect(await host.send("bob", agents(`r-${kind}`, kind, reply))).toMatchObject({ error: "rate_limited", details: { limit: "stored_bytes" } });
    }
    expect(await host.send("bob", agents("r1", "result", { ...reply, payload: { status: "completed" } }))).toHaveProperty("ok");
  });

  test("one sender cannot fill the board for the others, also after a restart and a move", async () => {
    const limits = { storedBytes: 10_000, storedBytesPerSender: 2_000 };
    const { host, board, dir } = await start(limits);
    const message = (id: string) => ({ v: 1, board, message_id: id, kind: "message", recipient: "bob", payload: { text: "x".repeat(300) } });
    const full = { error: "rate_limited", details: { limit: "stored_bytes_per_sender" }, status: 429 };
    let sent = 0;
    while ("ok" in ((await host.send("alice", message(`a${sent}`))) as Json)) sent++;
    expect(sent).toBeGreaterThan(1);
    expect(await host.send("alice", message("more"))).toMatchObject(full);
    expect(await host.send("carol", message("c1"))).toHaveProperty("ok");

    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
    const again = (await start(limits, dir)).host;
    expect(await again.send("alice", message("more"))).toMatchObject(full);
    expect(await again.send("carol", message("c2"))).toHaveProperty("ok");

    // The new home counts each sender's share from the messages it takes over.
    const next = (await start(limits)).host;
    const to = `https://b.test/boards/${board}`;
    const moved = await again.move(board, to, await next.prepareImport(board));
    await next.import(board, moved.export, to, moved.sealedSeed);
    expect(await next.send("alice", message("more"))).toMatchObject(full);
    expect(await next.send("carol", message("c3"))).toHaveProperty("ok");
  });

  // Its writes, one by one until the board is full, take a slow disk some seconds.
  test("results and heartbeats on a full board stay within a tenth of the cap", async () => {
    const cap = 100_000;
    const { host, board, time, dir } = await start({ storedBytes: cap, writesPerSender: null, writesPerBoard: null });
    const stored = () => {
      const db = new Database(join(dir, `${board}.sqlite`), { readonly: true });
      try {
        return (db.query("SELECT SUM(length(CAST(envelope AS BLOB))) FROM messages").values()[0] as number[])[0]!;
      } finally {
        db.close();
      }
    };
    const full = { error: "rate_limited", details: { limit: "stored_bytes" } };
    const claim = { id: "T1", generation: 1 };
    expect(await host.send("alice", cardEnv(board, "c0", "card.create", { id: "T1" }, { title: "t" }))).toHaveProperty("ok");
    expect(await host.send("bob", cardEnv(board, "c1", "card.claim", claim, { lease_ms: 60_000 }))).toHaveProperty("ok");
    let assigns = 0;
    for (;;) {
      const e = { v: 1, board, message_id: `a${assigns}`, kind: "assign", recipient: "bob", payload: {} };
      if ("error" in ((await host.send("alice", e)) as Json)) break;
      assigns++;
    }
    const result = (i: number, summary: string) => ({
      v: 1,
      board,
      message_id: `r${i}`,
      kind: "result",
      recipient: "alice",
      reply_to: `a${i}`,
      payload: { status: "completed", summary },
    });
    // Large results wait for room; the short form closes the assign.
    expect(await host.send("bob", result(0, "x".repeat(200_000)))).toMatchObject(full);
    let closed = 0;
    for (; closed < assigns; closed++) {
      if ("error" in ((await host.send("bob", result(closed, "x".repeat(1_000)))) as Json)) break;
    }
    expect(closed).toBeGreaterThan(0);
    expect(closed).toBeLessThan(assigns);
    let beats = 0;
    for (; beats < 1_000; beats++) {
      await time.advance(6_000);
      const hb = cardEnv(board, `h${beats}`, "card.heartbeat", { id: "T1", lease_epoch: 1 }, { lease_ms: 60_000 });
      if ("error" in ((await host.send("bob", hb)) as Json)) break;
    }
    expect(beats).toBeLessThan(1_000);
    expect(stored()).toBeGreaterThan(cap);
    expect(stored()).toBeLessThanOrEqual(cap * 1.1);
    // The card can still end, in short form.
    const end = (id: string, reason: string) =>
      cardEnv(board, id, "card.transition", { id: "T1", generation: 2, lease_epoch: 1 }, { to: "completed", reason });
    expect(await host.send("bob", end("t0", "x".repeat(5_000)))).toMatchObject(full);
    expect(await host.send("bob", end("t1", "x".repeat(3_000)))).toHaveProperty("ok");
  }, 120_000);

  test("a recipient with too many unacknowledged deliveries gets no more messages", async () => {
    const { host, board } = await start({ waitingDeliveries: 2 });
    const message = (id: string) => ({ v: 1, board, message_id: id, kind: "message", recipient: "bob", payload: {} });
    expect(await host.send("alice", message("m1"))).toHaveProperty("ok");
    expect(await host.send("alice", message("m2"))).toHaveProperty("ok");
    expect(await host.send("alice", message("m3"))).toMatchObject({ error: "rate_limited", details: { limit: "waiting_deliveries" } });
    const inbox = (await host.inbox(board, "bob")) as { ok: { epoch: string; items: { dseq: number }[] } };
    expect(await host.ack(board, "bob", inbox.ok.epoch, 2)).toHaveProperty("ok");
    expect(await host.send("alice", message("m3"))).toHaveProperty("ok");
  });

  test("inbox, ready and get_card reads share each agent's read limit", async () => {
    const { host, board, time } = await start({ readsPerAgent: { perSecond: 10, burst: 2 } });
    expect(await host.inbox(board, "bob")).toHaveProperty("ok");
    expect(await host.ready(board, "bob")).toHaveProperty("ok");
    expect(await host.inbox(board, "bob")).toEqual({
      error: "rate_limited",
      message: "admission policy refused this request",
      details: { retry_after_ms: 100, limit: "reads_per_agent" },
      status: 429,
    });
    expect(await host.getCard(board, "bob", "T1")).toMatchObject({ error: "rate_limited", details: { limit: "reads_per_agent" } });
    expect(await host.ready(board, "alice")).toHaveProperty("ok");
    await time.advance(100);
    // A refused read of a card counts too.
    expect(await host.getCard(board, "bob", "T1")).toMatchObject({ error: "unknown_card" });
    expect(await host.ready(board, "bob")).toMatchObject({ error: "rate_limited" });
  });

  test("whoami and list_cards count against the same limit, over MCP and as a query", async () => {
    const { host, board, time } = await start({ readsPerAgent: { perSecond: 10, burst: 1 } });
    const refused = { error: "rate_limited", details: { limit: "reads_per_agent" } };
    const call = async (tool: string, args: Json = {}) => (await callTool(host, "bob", tool, { board, ...args })).structuredContent;
    expect(await call("whoami")).toMatchObject({ agent: "bob" });
    expect(await call("list_cards")).toMatchObject(refused);
    await time.advance(100);
    // A bad argument spends nothing.
    expect(await call("list_cards", { role: "all" })).toMatchObject({ error: "bad_request" });
    expect(await call("list_cards")).toEqual({ cards: [] });
    expect(await call("whoami")).toMatchObject(refused);
    for (const tool of ["whoami", "list_cards"]) {
      expect(await host.query(board, LAPTOP, "bob", tool)).toMatchObject(refused);
      expect(await host.query(board, "stranger", "bob", tool)).toMatchObject({ error: "unauthenticated" });
      await time.advance(100);
      expect(await host.query(board, LAPTOP, "bob", tool)).toHaveProperty("ok");
      expect(await call(tool)).toMatchObject(refused);
    }
  });

  test("ack and card reads count against the same limit", async () => {
    const { host, board, time } = await start({ readsPerAgent: { perSecond: 10, burst: 2 } });
    const refused = { error: "rate_limited", details: { retry_after_ms: 100, limit: "reads_per_agent" }, status: 429 };
    const inbox = (await host.inbox(board, "bob")) as { ok: { epoch: string } };
    const ack = () => host.ack(board, "bob", inbox.ok.epoch, 0);
    expect(await ack()).toHaveProperty("ok");
    expect(await ack()).toMatchObject(refused);
    expect(await host.cards(board, "bob", {})).toMatchObject(refused);
    // An ack a machine passes on for the agent counts too, but only from one peer policy allows.
    expect(await host.query(board, LAPTOP, "bob", "ack", { epoch: inbox.ok.epoch, through: 0 })).toMatchObject(refused);
    expect(await host.query(board, "stranger", "bob", "ack", { epoch: inbox.ok.epoch, through: 0 })).toMatchObject({ error: "unauthenticated" });
    expect(await host.cards(board, "alice", {})).toHaveProperty("ok");
    await time.advance(100);
    expect(await host.cards(board, "bob", {})).toHaveProperty("ok");
    expect(await ack()).toMatchObject(refused);
  });

  test("an agent may hold only so many wake streams", async () => {
    const { host, board } = await start({ wakeConnections: 2 });
    const socket = (): WakeSocket => ({ send: () => undefined, close: () => undefined });
    const [a, b] = [socket(), socket()];
    expect(await host.openWake(board, "bob", a, undefined)).toBeUndefined();
    expect(await host.openWake(board, "bob", b, undefined)).toBeUndefined();
    expect(await host.openWake(board, "bob", socket(), undefined)).toMatchObject({ error: "rate_limited", details: { limit: "wake_connections" } });
    expect(await host.openWake(board, "carol", socket(), undefined)).toBeUndefined();
    host.closeWake(board, "bob", a);
    expect(await host.openWake(board, "bob", socket(), undefined)).toBeUndefined();
  });

  test("cascades run in paced batches, in order, with other work between them", async () => {
    const { host, board, time, dir } = await start({ cascades: { perSecond: 1, burst: 3 }, cascadeBatch: 2 });
    const send = (agent: string, e: Json) => host.send(agent, e) as Promise<Json>;
    await send("alice", cardEnv(board, "r", "card.create", { id: "root" }, { title: "root" }));
    const deps = ["d1", "d2", "d3", "d4", "d5"];
    for (const d of deps) {
      await send("alice", cardEnv(board, `c-${d}`, "card.create", { id: d }, { title: d, prerequisites: [{ card: "root", on_failure: "cancel" }] }));
    }
    await send("bob", cardEnv(board, "claim", "card.claim", { id: "root", generation: 1 }, {}));
    const failed = await send("bob", cardEnv(board, "fail", "card.transition", { id: "root", generation: 2, lease_epoch: 1 }, { to: "failed" }));
    // The send drains one batch of two and says more are queued.
    expect(failed).toHaveProperty("cascades_pending", true);

    const cascaded = () => {
      const db = new Database(join(dir, `${board}.sqlite`), { readonly: true });
      try {
        return db.query("SELECT card FROM messages WHERE kind = 'card.cascade' ORDER BY seq").values().map((r) => r[0]);
      } finally {
        db.close();
      }
    };
    // The send wrote the batch of two: the settle pass the host runs right
    // after it writes no more, and comes back once other work had a turn.
    expect(cascaded()).toEqual(["d1", "d2"]);
    await time.advance(0);
    // It takes the burst's last token.
    expect(cascaded()).toEqual(["d1", "d2", "d3"]);
    // A client write runs while the pacer waits, and writes no cascade.
    expect(await send("alice", cardEnv(board, "x", "card.create", { id: "x" }, { title: "x" }))).toHaveProperty("ok");
    expect(cascaded()).toEqual(["d1", "d2", "d3"]);
    await time.advance(1_000);
    expect(cascaded()).toEqual(["d1", "d2", "d3", "d4"]);
    await time.advance(1_000);
    expect(cascaded()).toEqual(deps);

    // A sweep is unpaced: it drains whatever is queued now.
    expect(await host.sweep(board)).toEqual({ ok: {} });
  });

  test("a passed lease expires while cascades wait on the pacer", async () => {
    // One cascade every 1,000 seconds: the queue outlives the lease.
    const { host, board, time, dir } = await start({ cascades: { perSecond: 0.001, burst: 1 }, cascadeBatch: 1 });
    const send = (agent: string, e: Json) => host.send(agent, e) as Promise<Json>;
    await send("alice", cardEnv(board, "r", "card.create", { id: "root" }, { title: "root" }));
    for (const d of ["d1", "d2", "d3"]) {
      await send("alice", cardEnv(board, `c-${d}`, "card.create", { id: d }, { title: d, prerequisites: [{ card: "root", on_failure: "cancel" }] }));
    }
    await send("alice", cardEnv(board, "l", "card.create", { id: "L" }, { title: "leased" }));
    expect(await send("carol", cardEnv(board, "cl", "card.claim", { id: "L", generation: 1 }, { lease_ms: 60_000 }))).toHaveProperty("ok");
    await send("bob", cardEnv(board, "claim", "card.claim", { id: "root", generation: 1 }, {}));
    expect(await send("bob", cardEnv(board, "fail", "card.transition", { id: "root", generation: 2, lease_epoch: 1 }, { to: "failed" }))).toHaveProperty(
      "cascades_pending",
      true,
    );

    const count = (kind: string) => {
      const db = new Database(join(dir, `${board}.sqlite`), { readonly: true });
      try {
        return (db.query("SELECT COUNT(*) FROM messages WHERE kind = ?").values(kind)[0] as number[])[0];
      } finally {
        db.close();
      }
    };
    expect(count("card.cascade")).toBe(1);
    expect(count("card.expire")).toBe(0);
    await time.advance(60_000);
    // L's lease passed while two cascades still wait: it expires anyway.
    expect(count("card.expire")).toBe(1);
    expect(count("card.cascade")).toBe(1);
  });
});
