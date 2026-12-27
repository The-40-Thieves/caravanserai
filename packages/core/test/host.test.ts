// The Bun host: board files, per-board queues, wake events and lease expiry
// across restarts. Needs the release wasm build (see smoke.test.ts).

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../src/bun";
import { BoardHost, type HostOptions, type Timers, type WakeEvent, ulid } from "../src/host";
import type { Signer } from "../src/index";

const WASM = new URL(
  "../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm",
  import.meta.url,
);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const T0 = 1_797_000_000_000;
const ACTIONS = ["card.create", "card.claim", "card.heartbeat", "card.transition"];

/** A clock and timers the test advances by hand. */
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
    armed: () => [...pending.values()].map((p) => p.at).sort(),
    /** Move the clock without firing any timer (a host stalled or busy). */
    jump(ms: number) {
      now += ms;
    },
    /** Move the clock and fire every timer that has come due. */
    async advance(ms: number) {
      now += ms;
      for (const [k, p] of [...pending]) {
        if (p.at <= now) {
          pending.delete(k);
          p.fn();
        }
      }
      // Let the queued sweeps run.
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

function policy(now: () => number, edges: [string, string, string][]): Policy {
  const allowed = new Set(edges.map((e) => e.join("\u0000")));
  return {
    now,
    edge: (s, r, a) => allowed.has([s, r, a].join("\u0000")),
    admit: () => undefined,
    approve: () => ({ approval: "allow" }),
  };
}

const EDGES: [string, string, string][] = [
  ["alice", "bob", "message"],
  ...["alice", "bob"].flatMap((a) => ACTIONS.map((k) => [a, "@board", k] as [string, string, string])),
];

const dirs: string[] = [];
const hosts: BoardHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "caravanserai-host-"));
  dirs.push(d);
  return d;
}

/** A synchronous Ed25519 signer on node:crypto, standing in for a host-held key. */
function nodeSigner(): Signer {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    keyId: `ed25519:${publicKey.export({ format: "jwk" }).x as string}`,
    sign: (message) => new Uint8Array(sign(null, message, privateKey)),
  };
}

async function start(dir: string, time = fakeTime(), errors: unknown[] = [], more: Partial<HostOptions> = {}) {
  const host = await BoardHost.start({
    dir,
    wasm: readFileSync(WASM),
    policy: () => policy(time.now, EDGES),
    timers: time.timers,
    onError: (e) => errors.push(e),
    ...more,
  });
  hosts.push(host);
  return host;
}

async function stop(host: BoardHost) {
  hosts.splice(hosts.indexOf(host), 1);
  await host.close();
}

const env = (board: string, messageId: string, kind: string, extra: Record<string, unknown>, payload: unknown) => ({
  v: 1,
  board,
  message_id: messageId,
  kind,
  payload,
  ...extra,
});
const card = (id: string, more: Record<string, unknown> = {}) => ({ card: { id, ...more }, recipient: "@board" });

describe.skipIf(!present)("Bun host", () => {
  test("ulid() makes 26 Crockford characters that sort by time", () => {
    const a = ulid(T0);
    const b = ulid(T0 + 1);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a.slice(0, 10) < b.slice(0, 10)).toBe(true);
  });

  test("create writes one store and one 0600 key per board; boards stay apart", async () => {
    const dir = tempDir();
    const host = await start(dir);
    const { board: a, key } = await host.create();
    const { board: b } = await host.create();
    expect(key).toMatch(/^ed25519:/);
    expect(existsSync(join(dir, `${a}.sqlite`))).toBe(true);
    expect(readFileSync(join(dir, `${a}.key`), "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
    if (process.platform !== "win32") expect(statSync(join(dir, `${a}.key`)).mode & 0o777).toBe(0o600);
    expect(host.boards()).toEqual([a, b].sort());

    const sent = await host.send("alice", env(a, "m1", "message", { recipient: "bob" }, { text: "hi" }));
    expect(sent).toHaveProperty("ok.seq", 1);
    // The same envelope on the other board is that board's first write.
    expect(await host.send("alice", env(b, "m1", "message", { recipient: "bob" }, { text: "hi" }))).toHaveProperty("ok.seq", 1);
    expect(await host.inbox(a, "bob")).toHaveProperty("ok.items.length", 1);

    await expect(host.create(a)).rejects.toThrow(/already exists/);
    await expect(host.create("../escape")).rejects.toThrow(/not a ULID/);
  });

  /** The mode of every file in `dir`, by the end of its name. */
  const modes = (dir: string) => Object.fromEntries(readdirSync(dir).map((name) => [name.replace(/^[0-9A-Z]{26}/, ""), statSync(join(dir, name)).mode & 0o777]));

  // Windows has no such modes.
  test.skipIf(process.platform === "win32")("what the host makes is for its owner only, whatever the umask", async () => {
    const parent = join(tempDir(), "made");
    const dir = join(parent, "boards");
    const umask = process.umask(0);
    try {
      // The host asks for the policy in the middle of making a store.
      const seen: Record<string, number>[] = [];
      const host = await start(dir, fakeTime(), [], { policy: () => (seen.push(modes(dir)), policy(() => T0, EDGES)) });
      const { board } = await host.create();
      expect(await host.send("alice", env(board, "m1", "message", { recipient: "bob" }, {}))).toHaveProperty("ok");
      seen.push(modes(dir));
      expect(Object.keys(seen[0]!)).toContain(".sqlite");
      expect(Object.keys(seen[1]!)).toEqual(expect.arrayContaining(["host.lock", ".key", ".sqlite", ".sqlite-wal", ".sqlite-shm"]));
      for (const files of seen) expect(files).toEqual(Object.fromEntries(Object.keys(files).map((name) => [name, 0o600])));
      expect([parent, dir].map((d) => statSync(d).mode & 0o777)).toEqual([0o700, 0o700]);
    } finally {
      process.umask(umask);
    }
  });

  test.skipIf(process.platform === "win32")("a directory and files that were there keep their modes", async () => {
    const dir = join(tempDir(), "boards");
    mkdirSync(dir);
    chmodSync(dir, 0o750);
    const first = await start(dir);
    const { board } = await first.create();
    await stop(first);
    const old = ["host.lock", `${board}.sqlite`].map((name) => join(dir, name));
    // macOS has an SQLite that leaves -wal and -shm there, so the docs change their modes with the store's.
    for (const name of readdirSync(dir)) if (/^host\.lock$|\.sqlite/.test(name)) chmodSync(join(dir, name), 0o640);

    const second = await start(dir);
    expect(second.unavailable().size).toBe(0);
    expect([dir, ...old].map((path) => statSync(path).mode & 0o777)).toEqual([0o750, 0o640, 0o640]);
    // SQLite gives the files it makes beside a store the store's mode.
    expect(await second.send("alice", env(board, "m1", "message", { recipient: "bob" }, {}))).toHaveProperty("ok");
    expect(["-wal", "-shm"].map((end) => statSync(`${old[1]}${end}`).mode & 0o777)).toEqual([0o640, 0o640]);
  });

  test("a store and a lock file that a crash left empty do not stop the next start", async () => {
    const dir = tempDir();
    const first = await start(dir);
    const { board, key } = await first.create();
    await stop(first);
    for (const name of [`${board}.sqlite`, "host.lock"]) truncateSync(join(dir, name));

    const second = await start(dir);
    expect(second.unavailable().size).toBe(0);
    expect(second.boards()).toEqual([board]);
    const sent = (await second.send("alice", env(board, "m1", "message", { recipient: "bob" }, {}))) as { ok: { receipt: string } };
    expect(JSON.parse(sent.ok.receipt)).toMatchObject({ seq: 1, key });
  });

  test("unknown or malformed boards are refused before any file is touched", async () => {
    const dir = tempDir();
    const host = await start(dir);
    const stranger = ulid();
    expect(await host.send("alice", env(stranger, "m", "message", { recipient: "bob" }, {}))).toMatchObject({
      error: "wrong_board",
      status: 400,
    });
    expect(await host.inbox("../../etc", "bob")).toMatchObject({ error: "wrong_board" });
    expect(await host.send("alice", { v: 1 })).toMatchObject({ error: "bad_envelope", details: { path: "board" } });
    expect(await host.send("alice", "{not json")).toMatchObject({ error: "not_plain_json" });
    expect(existsSync(join(dir, `${stranger}.sqlite`))).toBe(false);
  });

  test("raw envelope text is routed by its board and reaches the core unchanged", async () => {
    const host = await start(tempDir());
    const { board } = await host.create();
    const text = JSON.stringify(env(board, "m1", "message", { recipient: "bob" }, { text: "hi" }));
    expect(await host.send("alice", text)).toHaveProperty("ok.seq", 1);
    // Duplicate member names stay visible to the core, which refuses them.
    const dup = `{"v":1,"board":"${board}","board":"${board}","message_id":"m2","kind":"message","recipient":"bob","payload":{}}`;
    expect(await host.send("alice", dup)).toMatchObject({ error: "not_plain_json" });
  });

  test("concurrent writes to one board serialize; a wake listener may write back without reentry", async () => {
    const host = await start(tempDir());
    const { board } = await host.create();
    const events: WakeEvent[] = [];
    const replies: Promise<unknown>[] = [];
    host.subscribe((e) => {
      events.push(e);
      // Writing from inside a wake listener must queue, not reenter the core.
      if (e.recipient === "bob" && e.dseq === 1) {
        replies.push(host.send("alice", env(board, "from-listener", "message", { recipient: "bob" }, {})));
      }
    });
    const sends = Array.from({ length: 20 }, (_, i) =>
      host.send("alice", env(board, `m${i}`, "message", { recipient: "bob" }, { i })),
    );
    const results = (await Promise.all(sends)) as { ok: { seq: number } }[];
    expect(results.map((r) => r.ok.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(await Promise.all(replies)).toEqual([expect.objectContaining({ ok: expect.objectContaining({ seq: 21 }) })]);
    expect(events.map((e) => e.dseq)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
    expect(events[0]).toEqual({
      v: 1,
      board,
      recipient: "bob",
      epoch: expect.any(String),
      dseq: 1,
      seq: 1,
      kind: "message",
    });
  });

  test("a throwing wake listener is reported and does not fail the write", async () => {
    const errors: unknown[] = [];
    const host = await start(tempDir(), fakeTime(), errors);
    const { board } = await host.create();
    host.subscribe(() => {
      throw new Error("listener broke");
    });
    expect(await host.send("alice", env(board, "m1", "message", { recipient: "bob" }, {}))).toHaveProperty("ok");
    expect(errors).toEqual([new Error("listener broke")]);
  });

  test("ack moves the cursor; ready lists claimable cards", async () => {
    const host = await start(tempDir());
    const { board } = await host.create();
    await host.send("alice", env(board, "m1", "message", { recipient: "bob" }, {}));
    const inbox = (await host.inbox(board, "bob")) as { ok: { epoch: string } };
    expect(await host.ack(board, "bob", inbox.ok.epoch, 1)).toEqual({ ok: { epoch: inbox.ok.epoch, cursor: 1 } });
    expect(await host.inbox(board, "bob")).toHaveProperty("ok.items.length", 0);

    await host.send("alice", env(board, "c", "card.create", card("T1"), { title: "build" }));
    expect(await host.ready(board, "bob")).toMatchObject({ ok: { cards: [{ id: "T1", generation: 1 }] } });
  });

  test("a lease expires on its timer with no other traffic, and wakes the holder", async () => {
    const time = fakeTime();
    const host = await start(tempDir(), time);
    const { board } = await host.create();
    const events: WakeEvent[] = [];
    host.subscribe((e) => events.push(e));
    await host.send("alice", env(board, "c", "card.create", card("T1"), { title: "build" }));
    expect(time.armed()).toEqual([]);
    expect(
      await host.send("bob", env(board, "k1", "card.claim", card("T1", { generation: 1 }), { lease_ms: 60_000 })),
    ).toHaveProperty("ok");
    expect(time.armed()).toEqual([T0 + 60_000]);

    await time.advance(59_999);
    expect(await host.ready(board, "alice")).toMatchObject({ ok: { cards: [] } });

    events.length = 0;
    await time.advance(1);
    expect(events.map((e) => e.kind)).toContain("card.expire");
    expect(time.armed()).toEqual([]);
    expect(await host.ready(board, "alice")).toMatchObject({ ok: { cards: [{ id: "T1" }] } });
  });

  test("sweep() expires every passed lease, past one batch, before it resolves", async () => {
    const time = fakeTime();
    const host = await start(tempDir(), time);
    const { board } = await host.create();
    const ids = Array.from({ length: 70 }, (_, i) => `T${String(i).padStart(2, "0")}`);
    for (const id of ids) {
      await host.send("alice", env(board, `c-${id}`, "card.create", card(id), { title: id }));
      await host.send("bob", env(board, `k-${id}`, "card.claim", card(id, { generation: 1 }), { lease_ms: 1_000 }));
    }
    const expired = new Set<string>();
    host.subscribe((e) => {
      if (e.kind === "card.expire" && e.card) expired.add(e.card);
    });
    // All 70 leases pass, and no timer gets to fire before the sweep.
    time.jump(1_000);
    expect(await host.sweep(board)).toEqual({ ok: {} });
    // Every expiry has committed by the time sweep() resolves.
    expect(expired.size).toBe(70);
    expect(time.armed()).toEqual([]);
  });

  test("a heartbeat pushes the timer out", async () => {
    const time = fakeTime();
    const host = await start(tempDir(), time);
    const { board } = await host.create();
    await host.send("alice", env(board, "c", "card.create", card("T1"), { title: "build" }));
    await host.send("bob", env(board, "k1", "card.claim", card("T1", { generation: 1 }), { lease_ms: 60_000 }));
    await time.advance(30_000);
    expect(await host.send("bob", env(board, "h1", "card.heartbeat", card("T1", { lease_epoch: 1 }), { lease_ms: 60_000 }))).toHaveProperty("ok");
    expect(time.armed()).toEqual([T0 + 90_000]);
  });

  test("a lease that passed while the host was down expires at start-up", async () => {
    const dir = tempDir();
    const time = fakeTime();
    const first = await start(dir, time);
    const { board } = await first.create();
    await first.send("alice", env(board, "c", "card.create", card("T1"), { title: "build" }));
    await first.send("bob", env(board, "k1", "card.claim", card("T1", { generation: 1 }), { lease_ms: 60_000 }));
    const receipts = (await first.inbox(board, "alice")) as { ok: { items: unknown[] } };
    await stop(first);

    // Down for two minutes; no timer fired.
    await time.advance(120_000);
    const second = await start(dir, time);
    expect(second.boards()).toEqual([board]);
    // The expiry ran during start-up: alice can claim again, and history is intact.
    expect(await second.ready(board, "alice")).toMatchObject({ ok: { cards: [{ id: "T1" }] } });
    const after = (await second.inbox(board, "alice")) as { ok: { items: unknown[] } };
    expect(after.ok.items.length).toBeGreaterThan(receipts.ok.items.length);
    // And the chain continues on the same key.
    const next = (await second.send("alice", env(board, "m9", "message", { recipient: "bob" }, {}))) as {
      ok: { receipt: string };
    };
    expect(JSON.parse(next.ok.receipt).prev).not.toBe(`sha256:${"0".repeat(64)}`);
  });

  test("a lease still running at restart is re-armed from the store", async () => {
    const dir = tempDir();
    const time = fakeTime();
    const first = await start(dir, time);
    const { board } = await first.create();
    await first.send("alice", env(board, "c", "card.create", card("T1"), { title: "build" }));
    await first.send("bob", env(board, "k1", "card.claim", card("T1", { generation: 1 }), { lease_ms: 60_000 }));
    await stop(first);
    const second = await start(dir, time);
    expect(time.armed()).toEqual([T0 + 60_000]);
    await time.advance(60_000);
    expect(await second.ready(board, "alice")).toMatchObject({ ok: { cards: [{ id: "T1" }] } });
  });

  test("a second host on the same directory is refused, and the lock frees on close", async () => {
    const dir = tempDir();
    const first = await start(dir);
    await expect(start(dir)).rejects.toThrow(/in use by another host/);
    await stop(first);
    expect((await start(dir)).boards()).toEqual([]);
  });

  test("the lock is held by the OS, not by file contents: another process is refused", async () => {
    const dir = tempDir();
    await start(dir);
    // A separate process cannot take the lock while this host holds it.
    const child = Bun.spawnSync(
      [process.execPath, "-e", `
        const { Database } = require("bun:sqlite");
        const db = new Database(${JSON.stringify(join(dir, "host.lock"))});
        db.run("PRAGMA busy_timeout = 0");
        db.run("PRAGMA locking_mode = EXCLUSIVE");
        try { db.run("DELETE FROM host"); console.log("took"); } catch (e) { console.log("refused"); }
      `],
      { stdout: "pipe" },
    );
    expect(child.stdout.toString().trim()).toBe("refused");
  });

  test("a lock file left by a process that died does not block start-up", async () => {
    const dir = tempDir();
    // A crash leaves the file but the OS has dropped the lock with the process.
    const child = Bun.spawnSync([process.execPath, "-e", `
      const { Database } = require("bun:sqlite");
      const db = new Database(${JSON.stringify(join(dir, "host.lock"))}, { create: true });
      db.run("PRAGMA locking_mode = EXCLUSIVE");
      db.run("CREATE TABLE host (pid INTEGER)");
      db.run("INSERT INTO host VALUES (1)");
      process.exit(0);
    `]);
    expect(child.exitCode).toBe(0);
    expect(existsSync(join(dir, "host.lock"))).toBe(true);
    expect((await start(dir)).boards()).toEqual([]);
  });

  test("a board whose key is missing is held back without stopping the others", async () => {
    const dir = tempDir();
    const first = await start(dir);
    const { board: broken } = await first.create();
    const { board: fine } = await first.create();
    await stop(first);
    rmSync(join(dir, `${broken}.key`));

    const errors: unknown[] = [];
    const second = await start(dir, fakeTime(), errors);
    // No new key was minted for it, and it is not served.
    expect(existsSync(join(dir, `${broken}.key`))).toBe(false);
    expect(second.boards()).toEqual([fine]);
    expect([...second.unavailable().keys()]).toEqual([broken]);
    expect(errors).toEqual([new Error(`board ${broken} has no signing key`)]);
    // The reason stays with the operator: a call's answer does not carry it.
    expect(second.unavailable().get(broken)).toBe(`board ${broken} has no signing key`);
    expect(await second.inbox(broken, "bob")).toEqual({ host_error: `board ${broken} is unavailable` });
    await expect(second.create(broken)).rejects.toThrow(/already exists/);
    // The healthy board works.
    expect(await second.send("alice", env(fine, "m1", "message", { recipient: "bob" }, {}))).toHaveProperty("ok.seq", 1);
  });

  test("a new store is stamped with the core's schema version (THE-1935)", async () => {
    const dir = tempDir();
    const host = await start(dir);
    const { board } = await host.create();
    await stop(host);
    const db = new Database(join(dir, `${board}.sqlite`), { readonly: true });
    try {
      expect(db.query("SELECT v FROM meta WHERE k = 'schema_version'").values()).toEqual([["3"]]);
    } finally {
      db.close();
    }
  });

  test("a store an unversioned build made is stamped on open, its receipts unchanged", async () => {
    const dir = tempDir();
    const first = await start(dir);
    const { board } = await first.create();
    await first.send("alice", env(board, "m1", "message", { recipient: "bob" }, {}));
    await stop(first);
    const path = join(dir, `${board}.sqlite`);
    const receipts = () => {
      const db = new Database(path, { readonly: true });
      try {
        return db.query("SELECT seq, hash, body FROM receipts ORDER BY seq").values();
      } finally {
        db.close();
      }
    };
    const before = receipts();
    const db = new Database(path);
    db.run("DELETE FROM meta WHERE k = 'schema_version'");
    db.close();

    const second = await start(dir);
    expect(second.unavailable().size).toBe(0);
    expect(await second.send("alice", env(board, "m2", "message", { recipient: "bob" }, {}))).toHaveProperty("ok.seq", 2);
    await stop(second);
    expect(receipts().slice(0, 1)).toEqual(before);
    const check = new Database(path, { readonly: true });
    try {
      expect(check.query("SELECT v FROM meta WHERE k = 'schema_version'").values()).toEqual([["3"]]);
    } finally {
      check.close();
    }
  });

  test("a store a newer build wrote is held back untouched, naming both versions", async () => {
    const dir = tempDir();
    const first = await start(dir);
    const { board } = await first.create();
    const { board: fine } = await first.create();
    expect(await first.send("alice", env(board, "m1", "message", { recipient: "bob" }, {}))).toHaveProperty("ok.seq", 1);
    await stop(first);
    const path = join(dir, `${board}.sqlite`);
    const db = new Database(path);
    db.run("UPDATE meta SET v = '7' WHERE k = 'schema_version'");
    // Layout and every row a receipt or the chain head depends on.
    const snapshot = (d: Database) => ({
      layout: d.query("SELECT type, name, sql FROM sqlite_master ORDER BY name").values(),
      receipts: d.query("SELECT seq, hash, body FROM receipts ORDER BY seq").values(),
      messages: d.query("SELECT * FROM messages ORDER BY seq").values(),
      meta: d.query("SELECT k, v FROM meta ORDER BY k").values(),
    });
    const before = snapshot(db);
    expect(before.receipts).toHaveLength(1);
    db.close();

    const errors: unknown[] = [];
    const second = await start(dir, fakeTime(), errors);
    const why = second.unavailable().get(board);
    expect(why).toContain("store schema version 7 is newer than this build's 3");
    expect(second.boards()).toEqual([fine]);
    expect(await second.inbox(board, "bob")).toEqual({ host_error: `board ${board} is unavailable` });
    await stop(second);
    const after = new Database(path, { readonly: true });
    try {
      expect(snapshot(after)).toEqual(before);
      expect(after.query("SELECT v FROM meta WHERE k = 'schema_version'").values()).toEqual([["7"]]);
    } finally {
      after.close();
    }
  });

  test("a host signer signs receipts with its own key; no seed is written", async () => {
    const dir = tempDir();
    const signer = nodeSigner();
    const host = await start(dir, fakeTime(), [], { signer: () => signer });
    const { board, key } = await host.create();
    expect(key).toBe(signer.keyId);
    expect(existsSync(join(dir, `${board}.key`))).toBe(false);
    const sent = (await host.send("alice", env(board, "m1", "message", { recipient: "bob" }, {}))) as { ok: { receipt: string } };
    expect(JSON.parse(sent.ok.receipt)).toHaveProperty("key", signer.keyId);
    await stop(host);

    // Restarted with the same signer, the board opens and keeps its chain.
    const again = await start(dir, fakeTime(), [], { signer: () => signer });
    expect(await again.send("alice", env(board, "m2", "message", { recipient: "bob" }, {}))).toHaveProperty("ok.seq", 2);
  });

  test("a board whose key no longer matches its receipts is held back", async () => {
    const dir = tempDir();
    const signer = nodeSigner();
    const first = await start(dir, fakeTime(), [], { signer: () => signer });
    const { board } = await first.create();
    await first.send("alice", env(board, "m1", "message", { recipient: "bob" }, {}));
    await stop(first);

    // Another signer: refused, not a forked chain.
    const errors: unknown[] = [];
    const other = nodeSigner();
    const second = await start(dir, fakeTime(), errors, { signer: () => other });
    expect([...second.unavailable().keys()]).toEqual([board]);
    expect(String(errors[0])).toContain("does not match its receipts");
    await stop(second);

    // A seed swapped in under the board: refused too.
    writeFileSync(join(dir, `${board}.key`), `${"ab".repeat(32)}\n`);
    const third = await start(dir, fakeTime(), []);
    expect([...third.unavailable().keys()]).toEqual([board]);
  });

  test("a board with no receipts yet still refuses another signer", async () => {
    const dir = tempDir();
    const first = await start(dir, fakeTime(), [], { signer: () => nodeSigner() });
    const { board } = await first.create();
    await stop(first);
    const errors: unknown[] = [];
    const second = await start(dir, fakeTime(), errors, { signer: () => nodeSigner() });
    expect([...second.unavailable().keys()]).toEqual([board]);
    expect(String(errors[0])).toContain("is not its recorded key");
  });

  test("a failed expiry is reported and retried later, not spun on", async () => {
    const time = fakeTime();
    const errors: unknown[] = [];
    let failNow = false;
    const host = await BoardHost.start({
      dir: tempDir(),
      wasm: readFileSync(WASM),
      policy: () => ({
        ...policy(time.now, EDGES),
        now: () => {
          if (failNow) throw new Error("clock gone");
          return time.now();
        },
      }),
      timers: time.timers,
      onError: (e) => errors.push(e),
    });
    hosts.push(host);
    const { board } = await host.create();
    await host.send("alice", env(board, "c", "card.create", card("T1"), { title: "build" }));
    await host.send("bob", env(board, "k1", "card.claim", card("T1", { generation: 1 }), { lease_ms: 60_000 }));
    failNow = true;
    await time.advance(60_000);
    expect(errors.length).toBe(1);
    expect(time.armed()).toEqual([T0 + 61_000]);
    failNow = false;
    await time.advance(1_000);
    expect(await host.ready(board, "alice")).toMatchObject({ ok: { cards: [{ id: "T1" }] } });
  });

  test("calls after close are refused", async () => {
    const host = await start(tempDir());
    const { board } = await host.create();
    await stop(host);
    expect(await host.inbox(board, "bob")).toEqual({ host_error: "host is closed" });
    await expect(host.create()).rejects.toThrow(/closed/);
  });
});
