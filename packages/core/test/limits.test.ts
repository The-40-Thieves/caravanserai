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

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const T0 = 1_797_000_000_000;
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

async function start(limits: Partial<Limits>) {
  const time = fakeTime();
  const dir = mkdtempSync(join(tmpdir(), "caravanserai-limits-"));
  dirs.push(dir);
  const host = await BoardHost.start({
    dir,
    wasm: readFileSync(WASM),
    policy: (): Policy => {
      const admission = new Admission(limits, time.now);
      return {
        now: time.now,
        edge: (s, r, a) => (r === "@board" ? KINDS.includes(a) : a === "message"),
        admit: (request) => admission.admit(request),
        approve: () => ({ approval: "allow" }),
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

  test("inbox and ready reads share each agent's read limit", async () => {
    const { host, board, time } = await start({ readsPerAgent: { perSecond: 10, burst: 2 } });
    expect(await host.inbox(board, "bob")).toHaveProperty("ok");
    expect(await host.ready(board, "bob")).toHaveProperty("ok");
    expect(await host.inbox(board, "bob")).toEqual({
      error: "rate_limited",
      message: "admission policy refused this request",
      details: { retry_after_ms: 100, limit: "reads_per_agent" },
      status: 429,
    });
    expect(await host.ready(board, "alice")).toHaveProperty("ok");
    await time.advance(100);
    expect(await host.ready(board, "bob")).toHaveProperty("ok");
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
    // The send wrote two; the settle pass the host runs after it took the
    // burst's last token.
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
