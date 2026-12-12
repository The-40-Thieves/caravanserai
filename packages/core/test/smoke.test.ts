// Smoke test: the wasm core driven from Bun against bun:sqlite.
// Build the module first:
//   cargo build -p caravanserai-core-wasm --target wasm32-unknown-unknown --release

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { BunBoard } from "../src/bun";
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
  const b = new BunBoard(core, db, {
    now: clock ?? (() => now),
    edge: (s, r, a) => allowed.has([s, r, a].join("\u0000")),
    admit: () => undefined,
    approve: () => ({ approval: "allow" }),
  });
  const seed = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const opened = core.call({ sql: () => [], now: () => now, edge: () => false, admit: () => undefined, approve: () => ({ approval: "deny" }) }, {
    op: "open",
    board: BOARD,
    seed,
  });
  expect(opened).toHaveProperty("ok.key");
  expect(b.write({ op: "init" })).toEqual({ ok: {} });
  return { b, db, advance: (ms: number) => (now += ms) };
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
    expect(b.read({ op: "next_expiry" })).toEqual({ ok: T0 + 60_000 });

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
});
