// Moving a board between two Bun hosts (spec section 12.4) and the home
// records they serve (12.3): the operator calls move(), import() and
// releaseKey(), with the seed sealed to the new home's prepareImport() key (F-11), and a moved board's refusals across a restart. Needs the
// release wasm build (see smoke.test.ts).

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Admission } from "../src/admission";
import { BunBoard, type Policy } from "../src/bun";
import { homeHandler } from "../src/home";
import { BoardHost, BoardRefused, type HostOptions, type MoveOptions } from "../src/host";
import type { Signer } from "../src/index";
import { mcpHandler } from "../src/mcp";
import { createSealKey, SealError, withMaxExport } from "../src/seal";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const policy: Policy = {
  now: () => Date.now(),
  edge: (s, r, k) => s === "alice" && r === "bob" && k === "message",
  admit: () => undefined,
  approve: () => ({ approval: "allow" }),
};

const dirs: string[] = [];
const hosts: BoardHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const at = (name: string) => (board: string) => `https://${name}.test/boards/${board}`;

async function start(dir: string, more: Partial<HostOptions> = {}): Promise<BoardHost> {
  const host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy: () => policy, onError: () => {}, warn: () => {}, ...more });
  hosts.push(host);
  return host;
}

async function stop(host: BoardHost): Promise<void> {
  hosts.splice(hosts.indexOf(host), 1);
  await host.close();
}

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "caravanserai-move-"));
  dirs.push(d);
  return d;
}

const message = (board: string, id: string) => ({
  v: 1,
  board,
  message_id: id,
  recipient: "bob",
  kind: "message",
  payload: { text: id },
});

const record = (text: string) => JSON.parse(text) as { home: string; since: number; key: string };

// A new home's key for moves whose seed nobody opens.
const SINK = (await createSealKey()).publicKey;

/** A board key the host holds itself, in place of a seed. */
function nodeSigner(): Signer {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { x } = publicKey.export({ format: "jwk" }) as { x: string };
  return { keyId: `ed25519:${x}`, sign: (m) => new Uint8Array(sign(null, m, privateKey)) };
}

describe.skipIf(!present)("Bun host: moving boards", () => {
  test("a moved board refuses send, inbox, ack and ready with moved, also after a restart without its key", async () => {
    const dir = tempDir();
    const a = await start(dir, { locator: at("a") });
    const { board } = await a.create();
    expect(await a.send("alice", message(board, "m1"))).toHaveProperty("ok");
    const seed = readFileSync(join(dir, `${board}.key`), "utf8").trim();
    const moved = await a.move(board, at("b")(board), SINK);
    // The seed leaves sealed to the new home's key, never in plaintext (F-11).
    expect(moved.sealedSeed).toMatch(/^sealed-seed\.v1\./);
    expect(JSON.stringify(moved)).not.toContain(seed);
    await a.releaseKey(board);
    expect(existsSync(join(dir, `${board}.key`))).toBe(false);

    const refusal = { error: "moved", status: 409, details: { home: at("b")(board) } };
    const check = async (host: BoardHost) => {
      expect(await host.send("alice", message(board, "m2"))).toMatchObject(refusal);
      expect(await host.inbox(board, "bob")).toMatchObject(refusal);
      expect(await host.ack(board, "bob", "e", 1)).toMatchObject(refusal);
      expect(await host.ready(board, "bob")).toMatchObject(refusal);
      expect(await host.sweep(board)).toMatchObject(refusal);
      // Elsewhere is refused; the same locator cannot export once the key is released.
      await expect(host.move(board, at("c")(board), SINK)).rejects.toBeInstanceOf(BoardRefused);
      await expect(host.move(board, at("b")(board), SINK)).rejects.toThrow(/key was released/);
    };
    await check(a);

    await stop(a);
    const again = await start(dir, { locator: at("a") });
    expect(again.unavailable().size).toBe(0);
    expect(again.boards()).toContain(board);
    await check(again);
    expect(record(await again.home(board))).toMatchObject({ home: at("b")(board) });
  });

  test("a moved board that still holds its seed is warned about, at the move and at start-up, until releaseKey", async () => {
    const dir = tempDir();
    const warnings: [string, string][] = [];
    const warn = (m: string, c: { board: string }) => warnings.push([c.board, m]);
    const a = await start(dir, { locator: at("a"), warn });
    const { board } = await a.create();
    const moved = await a.move(board, at("b")(board), SINK);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]![0]).toBe(board);
    expect(warnings[0]![1]).toContain("releaseKey");
    expect(warnings[0]![1]).toContain(at("b")(board));
    expect(warnings[0]![1]).not.toContain(moved.sealedSeed!);

    // A repeat (as after an export that failed) warns again; a refused move
    // elsewhere does not.
    await a.move(board, at("b")(board), SINK);
    expect(warnings).toHaveLength(2);
    await expect(a.move(board, at("c")(board), SINK)).rejects.toThrow();
    expect(warnings).toHaveLength(2);

    // A restart with the seed still here warns again.
    await stop(a);
    const again = await start(dir, { locator: at("a"), warn });
    expect(warnings).toHaveLength(3);
    expect(warnings[2]![0]).toBe(board);

    // Released: no warning at the next start.
    await again.releaseKey(board);
    await stop(again);
    await start(dir, { locator: at("a"), warn });
    expect(warnings).toHaveLength(3);
  });

  test("a warn callback that throws does not undo a move or stop start-up", async () => {
    const dir = tempDir();
    const errors: string[] = [];
    const more = {
      locator: at("a"),
      warn: () => {
        throw new Error("sink down");
      },
      onError: (_e: unknown, c: { during: string }) => errors.push(c.during),
    };
    const a = await start(dir, more);
    const { board } = await a.create();
    const moved = await a.move(board, at("b")(board), SINK);
    expect(moved.sealedSeed).toMatch(/^sealed-seed\.v1\./);
    expect(errors).toEqual(["warn"]);
    await stop(a);
    const again = await start(dir, more);
    expect(again.unavailable().size).toBe(0);
    expect(again.moved(board)).toBe(at("b")(board));
    expect(errors).toEqual(["warn", "warn"]);
  });

  test("a throwing onError or an unreadable old key does not fail a move or a restart", async () => {
    const dir = tempDir();
    const boom = () => {
      throw new Error("sink down");
    };
    const a = await start(dir, { locator: at("a"), warn: boom, onError: boom });
    const { board } = await a.create();
    expect((await a.move(board, at("b")(board), SINK)).sealedSeed).toMatch(/^sealed-seed\.v1\./);
    await stop(a);

    // The old copy of the seed is damaged: the moved board still serves.
    writeFileSync(join(dir, `${board}.key`), "not hex\n");
    const errors: string[] = [];
    const again = await start(dir, { locator: at("a"), onError: (_e, c) => errors.push(c.during) });
    expect(again.unavailable().size).toBe(0);
    expect(again.moved(board)).toBe(at("b")(board));
    expect(record(await again.home(board))).toMatchObject({ home: at("b")(board) });
    expect(errors).toEqual(["warn"]);
  });

  test("releaseKey refuses a board that has not moved", async () => {
    const dir = tempDir();
    const a = await start(dir, { locator: at("a") });
    const { board } = await a.create();
    await expect(a.releaseKey(board)).rejects.toThrow(/has not moved/);
    expect(existsSync(join(dir, `${board}.key`))).toBe(true);
  });

  test("a refused import (wrong locator) leaves no board behind, and the right one then succeeds", async () => {
    const a = await start(tempDir(), { locator: at("a") });
    const bDir = tempDir();
    const b = await start(bDir, { locator: at("b") });
    const { board, key } = await a.create();
    const first = (await a.send("alice", message(board, "m1"))) as { ok: { receipt: string } };
    const moved = await a.move(board, at("b")(board), await b.prepareImport(board));

    // The seal is bound to the locator it was made for: another one does not open it.
    const wrong = `https://elsewhere.test/boards/${board}`;
    await expect(b.import(board, moved.export, wrong, moved.sealedSeed)).rejects.toBeInstanceOf(SealError);
    expect(b.boards()).not.toContain(board);
    // Only the import key is left, so the import can be repeated.
    expect(readdirSync(bDir).filter((f) => f.startsWith(board))).toEqual([`${board}.import`]);

    // The same id imports cleanly at the right locator, and the import key is spent.
    expect(await b.import(board, moved.export, at("b")(board), moved.sealedSeed)).toMatchObject({ board, key });
    expect(existsSync(join(bDir, `${board}.import`))).toBe(false);
    // A retry at the new home gets the original receipt, as a duplicate.
    expect(await b.send("alice", message(board, "m1"))).toEqual({ duplicate: first.ok.receipt });
    const next = (await b.send("alice", message(board, "m2"))) as { ok: { seq: number } };
    expect(next.ok.seq).toBe(3);
  });

  test("an export changed on its way is refused whole, and the untouched one imports", async () => {
    const a = await start(tempDir(), { locator: at("a") });
    const b = await start(tempDir(), { locator: at("b") });
    const { board, key } = await a.create();
    await a.send("alice", message(board, "m1"));
    const moved = await a.move(board, at("b")(board), await b.prepareImport(board));

    // One more reader for alice's message, which no receipt speaks of.
    const altered = JSON.parse(moved.export) as { tables: { deliveries: unknown[][] } };
    altered.tables.deliveries.push(["carol", 1, 1]);
    const out = b.import(board, JSON.stringify(altered), at("b")(board), moved.sealedSeed);
    await expect(out).rejects.toMatchObject({ response: { error: "bad_request", message: expect.stringContaining("signature") } });
    expect(b.boards()).not.toContain(board);

    // Only the content is signed: formatting it differently changes nothing.
    const spaced = JSON.stringify(JSON.parse(moved.export), null, 2);
    expect(await b.import(board, spaced, at("b")(board), moved.sealedSeed)).toMatchObject({ board, key });
  });

  test("home() before and after a move, on both homes", async () => {
    const a = await start(tempDir(), { locator: at("a") });
    const b = await start(tempDir(), { locator: at("b") });
    const { board, key } = await a.create();

    const before = await a.home(board);
    expect(record(before)).toMatchObject({ home: at("a")(board), since: 1, key });
    // Stored once signed: the same record again.
    expect(await a.home(board)).toBe(before);

    await a.send("alice", message(board, "m1"));
    const moved = await a.move(board, at("b")(board), await b.prepareImport(board));
    const fromOld = await a.home(board);
    expect(fromOld).toBe(moved.record);
    expect(record(fromOld)).toMatchObject({ home: at("b")(board), since: 3, key });

    await b.import(board, moved.export, at("b")(board), moved.sealedSeed);
    await a.releaseKey(board);
    expect(record(await b.home(board))).toMatchObject({ home: at("b")(board), since: 3, key });
    // The old home still serves its record without its key.
    expect(await a.home(board)).toBe(fromOld);
  });

  test("home() without a locator option needs a stored record", async () => {
    const a = await start(tempDir());
    const { board } = await a.create();
    await expect(a.home(board)).rejects.toThrow(/no locator option/);
  });

  test("repeating a move to the same locator exports again and commits nothing; elsewhere is refused", async () => {
    const dir = tempDir();
    const a = await start(dir, { locator: at("a") });
    const { board } = await a.create();
    await a.send("alice", message(board, "m1"));
    const b = await start(tempDir(), { locator: at("b") });
    const to = await b.prepareImport(board);
    // Each seal is fresh; the export and record are the same.
    const same = ({ export: e, record: r }: { export: string; record: string }) => ({ e, r });
    const first = await a.move(board, at("b")(board), to);
    const again = await a.move(board, at("b")(board), to);
    expect(same(again)).toEqual(same(first));
    await expect(a.move(board, at("c")(board), to)).rejects.toBeInstanceOf(BoardRefused);

    // Across a restart too, while the key is still here.
    await stop(a);
    const restarted = await start(dir, { locator: at("a") });
    const third = await restarted.move(board, at("b")(board), to);
    expect(same(third)).toEqual(same(first));
    // The export still imports, with the latest seal: nothing was written by the repeats.
    await b.import(board, first.export, at("b")(board), third.sealedSeed);
  });

  test("a move whose export fails after the commit is finished by repeating it", async () => {
    const dir = tempDir();
    const a = await start(dir, { locator: at("a") });
    const { board } = await a.create();
    await a.send("alice", message(board, "m1"));
    const b = await start(tempDir(), { locator: at("b") });
    const to = await b.prepareImport(board);
    const exportBoard = BunBoard.prototype.exportBoard;
    BunBoard.prototype.exportBoard = () => {
      throw new Error("out of memory");
    };
    try {
      await expect(a.move(board, at("b")(board), to)).rejects.toThrow(/out of memory/);
    } finally {
      BunBoard.prototype.exportBoard = exportBoard;
    }
    // The move stands: the board takes no writes here.
    expect(await a.send("alice", message(board, "m2"))).toMatchObject({ error: "moved" });
    const { export: text, sealedSeed } = await a.move(board, at("b")(board), to);
    await b.import(board, text, at("b")(board), sealedSeed);
    expect(await b.send("alice", message(board, "m1"))).toHaveProperty("duplicate");
  });

  test("a move whose old store will not close is finished by repeating it", async () => {
    const errors: unknown[] = [];
    const a = await start(tempDir(), { locator: at("a"), onError: (e) => errors.push(e) });
    const { board } = await a.create();
    const b = await start(tempDir(), { locator: at("b") });
    const to = await b.prepareImport(board);
    const close = Database.prototype.close;
    let failures = 1;
    Database.prototype.close = function (...args) {
      close.apply(this, args);
      if (failures-- > 0) throw new Error("close failed");
    };
    try {
      await a.move(board, at("b")(board), to).catch((e) => errors.push(e));
    } finally {
      Database.prototype.close = close;
    }
    expect(errors.map(String)).toEqual(["Error: close failed"]);
    expect(a.moved(board)).toBe(at("b")(board));
    expect(await a.send("alice", message(board, "m2"))).toMatchObject({ error: "moved" });
    const { export: text, sealedSeed } = await a.move(board, at("b")(board), to);
    await b.import(board, text, at("b")(board), sealedSeed);
    expect(await b.send("alice", message(board, "m1"))).toHaveProperty("ok");
  });

  test("a live board whose key is gone is not moved, as nothing could seal it for the new home", async () => {
    const dir = tempDir();
    const a = await start(dir, { locator: at("a") });
    const { board } = await a.create();
    rmSync(join(dir, `${board}.key`));
    await expect(a.move(board, at("b")(board), SINK)).rejects.toThrow(/no signing key/);
    expect(a.moved(board)).toBeUndefined();
    expect(await a.send("alice", message(board, "m1"))).toHaveProperty("ok");
  });

  test("a board whose export is over the new home's limit does not move, and takes writes as before", async () => {
    const a = await start(tempDir(), { locator: at("a") });
    const { board } = await a.create();
    const big = (id: string) => ({ ...message(board, id), payload: { text: "x".repeat(20_000) } });
    for (const id of ["m1", "m2", "m3"]) expect(await a.send("alice", big(id))).toHaveProperty("ok");
    const to = at("b")(board);
    // The limit in the call, in the new home's key, or the smaller of both.
    for (const [key, options] of [
      [SINK, { maxExportBytes: 50_000 }],
      [withMaxExport(SINK, 50_000), {}],
      [withMaxExport(SINK, 50_000), { maxExportBytes: 1_000_000 }],
      [withMaxExport(SINK, 1_000_000), { maxExportBytes: 50_000 }],
    ] as const) {
      const refused = await a.move(board, to, key, options).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(BoardRefused);
      expect((refused as BoardRefused).response).toMatchObject({ error: "export_too_large", details: { limit: 50_000 } });
      expect(a.moved(board)).toBeUndefined();
    }
    for (const bad of [0, -1, 1.5, Number.NaN]) await expect(a.move(board, to, SINK, { maxExportBytes: bad })).rejects.toThrow(RangeError);
    expect(await a.send("alice", message(board, "m4"))).toMatchObject({ ok: { seq: 4 } });
    expect(record(await a.home(board))).toMatchObject({ home: at("a")(board) });

    expect((await a.move(board, to, withMaxExport(SINK, 100_000))).export.length).toBeLessThan(100_000);
    // Moved, it is exported again whatever its size.
    expect((await a.move(board, to, SINK, { maxExportBytes: 1 })).export.length).toBeGreaterThan(60_000);
  });

  test("with a host signer, a move that does not say what its new home takes is refused before anything commits", async () => {
    const dir = tempDir();
    const signer = nodeSigner();
    const a = await start(dir, { locator: at("a"), signer: () => signer });
    const { board } = await a.create();
    const to = at("b")(board);
    expect(await a.send("alice", { ...message(board, "m1"), payload: { text: "x".repeat(60_000) } })).toHaveProperty("ok");
    for (const args of [[], [undefined, {}], [undefined, { maxExportBytes: undefined }], ["ed25519:not-an-import-key"]] as [string?, MoveOptions?][]) {
      const refused = await a.move(board, to, ...args).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(TypeError);
      expect((refused as TypeError).message).toMatch(/maxExportBytes/);
      expect(a.moved(board)).toBeUndefined();
    }
    // A limit it was given, in the call or in the new home's key, is held to.
    for (const args of [[undefined, { maxExportBytes: 50_000 }], [withMaxExport(SINK, 50_000)], [withMaxExport(SINK, 50_000), { maxExportBytes: null }]] as [string?, MoveOptions?][]) {
      const refused = await a.move(board, to, ...args).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(BoardRefused);
      expect((refused as BoardRefused).response).toMatchObject({ error: "export_too_large", details: { limit: 50_000 } });
    }
    expect(await a.send("alice", message(board, "m2"))).toMatchObject({ ok: { seq: 2 } });
    expect(record(await a.home(board))).toMatchObject({ home: at("a")(board) });

    // No limit, said so.
    const moved = await a.move(board, to, undefined, { maxExportBytes: null });
    expect(moved.export.length).toBeGreaterThan(60_000);
    expect(moved.sealedSeed).toBeUndefined();
    // Repeated, also after a restart, it needs no limit.
    expect(await a.move(board, to)).toEqual(moved);
    await expect(a.move(board, at("c")(board))).rejects.toThrow(/moved elsewhere/);
    await stop(a);
    const again = await start(dir, { locator: at("a"), signer: () => signer });
    expect(await again.move(board, to)).toEqual(moved);
    const b = await start(tempDir(), { locator: at("b"), signer: () => signer });
    await b.import(board, moved.export, to);
    expect(await b.send("alice", message(board, "m3"))).toHaveProperty("ok");
  });

  test("with a host signer, a number or an import key is enough to move", async () => {
    const signer = nodeSigner();
    const a = await start(tempDir(), { signer: () => signer });
    for (const args of [[undefined, { maxExportBytes: 50_000 }], [SINK], [withMaxExport(SINK, 50_000)]] as [string?, MoveOptions?][]) {
      const { board } = await a.create();
      expect(await a.move(board, at("b")(board), ...args)).toHaveProperty("export");
      expect(a.moved(board)).toBe(at("b")(board));
    }
  });

  test("with a host signer, a move without a limit that waited for the real one is answered as a repeat", async () => {
    const signer = nodeSigner();
    const a = await start(tempDir(), { signer: () => signer });
    const { board } = await a.create();
    const to = at("b")(board);
    // All three wait in the board's queue. The first says no limit before
    // the board has moved, the last after.
    const [early, moved, late] = await Promise.allSettled([a.move(board, to), a.move(board, to, undefined, { maxExportBytes: null }), a.move(board, to)]);
    expect(early).toMatchObject({ status: "rejected", reason: expect.any(TypeError) });
    expect(moved).toMatchObject({ status: "fulfilled", value: { export: expect.any(String) } });
    expect(late).toEqual(moved);
  });

  test("a move that seals a seed may say that its new home has no limit, and the limit in the key still counts", async () => {
    const a = await start(tempDir(), { locator: at("a") });
    const { board } = await a.create();
    expect(await a.send("alice", { ...message(board, "m1"), payload: { text: "x".repeat(60_000) } })).toHaveProperty("ok");
    const to = at("b")(board);
    await expect(a.move(board, to, withMaxExport(SINK, 50_000), { maxExportBytes: null })).rejects.toThrow(/export_too_large/);
    await expect(a.move(board, to, undefined, { maxExportBytes: null })).rejects.toThrow(/prepareImport/);
    expect(await a.move(board, to, SINK, { maxExportBytes: null })).toHaveProperty("sealedSeed");
  });

  test("the export's size is taken with the queued cascades in it", async () => {
    const admission = new Admission({ cascades: { perSecond: 0.001, burst: 1 }, cascadeBatch: 1 });
    const dir = tempDir();
    const a = await start(dir, { policy: () => ({ ...policy, edge: () => true, admission }) });
    const { board } = await a.create();
    const card = (id: string, kind: string, c: Record<string, unknown>, payload: Record<string, unknown>) =>
      a.send("alice", { v: 1, board, message_id: id, recipient: "@board", kind, card: c, payload });
    await card("r", "card.create", { id: "root" }, { title: "root" });
    for (const d of ["d1", "d2", "d3"]) await card(d, "card.create", { id: d }, { title: d, prerequisites: [{ card: "root", on_failure: "cancel" }] });
    await card("claim", "card.claim", { id: "root", generation: 1 }, {});
    expect(await card("fail", "card.transition", { id: "root", generation: 2, lease_epoch: 1 }, { to: "failed" })).toHaveProperty("cascades_pending", true);
    const cascades = () => {
      const db = new Database(join(dir, `${board}.sqlite`), { readonly: true });
      try {
        return db.query("SELECT COUNT(*) FROM messages WHERE kind = 'card.cascade'").values()[0]![0];
      } finally {
        db.close();
      }
    };
    expect(cascades()).toBe(1);
    await expect(a.move(board, at("b")(board), SINK, { maxExportBytes: 5_000 })).rejects.toThrow(/export_too_large/);
    expect(cascades()).toBe(3);
  });

  test("a board its new home cannot take is brought back through a third home", async () => {
    // It moved to a home that never imported it: only that locator is left
    // to repeat the move to.
    const a = await start(tempDir(), { locator: at("a") });
    const { board } = await a.create();
    expect(await a.send("alice", message(board, "m1"))).toHaveProperty("ok");
    const stuck = at("do")(board);
    await a.move(board, stuck, SINK);
    await expect(a.move(board, at("c")(board), SINK)).rejects.toThrow(/moved elsewhere/);

    const between = await start(tempDir(), { locator: at("do") });
    const moved = await a.move(board, stuck, await between.prepareImport(board));
    await between.import(board, moved.export, stuck, moved.sealedSeed);
    await a.releaseKey(board);
    const c = await start(tempDir(), { locator: at("c") });
    const on = await between.move(board, at("c")(board), await c.prepareImport(board));
    await c.import(board, on.export, at("c")(board), on.sealedSeed);
    await between.releaseKey(board);
    expect(await c.send("alice", message(board, "m1"))).toHaveProperty("duplicate");
    expect(await c.send("alice", message(board, "m2"))).toHaveProperty("ok");
    expect(record(await c.home(board))).toMatchObject({ home: at("c")(board) });
  });

  test("a move to the board's own locator is refused before any home record", async () => {
    const a = await start(tempDir(), { locator: at("a") });
    const { board } = await a.create();
    await expect(a.move(board, at("a")(board), SINK)).rejects.toBeInstanceOf(BoardRefused);
    expect(await a.send("alice", message(board, "m1"))).toHaveProperty("ok");
  });

  test("a move without the new home's key is refused before board.move commits", async () => {
    const a = await start(tempDir(), { locator: at("a") });
    const { board } = await a.create();
    await expect(a.move(board, at("b")(board))).rejects.toThrow(/prepareImport/);
    await expect(a.move(board, at("b")(board), "ed25519:not-a-seal-key")).rejects.toThrow(/prepareImport/);
    // Well formed, but the zero point: sealing fails, and fails before the move commits.
    await expect(a.move(board, at("b")(board), `x25519:${"A".repeat(43)}`)).rejects.toThrow(SealError);
    // Shaped right, but not canonical base64url: also refused before the move commits.
    await expect(a.move(board, at("b")(board), `x25519:${"A".repeat(42)}B`)).rejects.toThrow(SealError);
    // Nothing moved: the board still takes writes, and its record still names this home.
    expect(await a.send("alice", message(board, "m1"))).toHaveProperty("ok");
    expect(a.moved(board)).toBeUndefined();
    expect(record(await a.home(board))).toMatchObject({ home: at("a")(board) });
  });

  test("prepareImport keeps one key per board until import, refuses a board it has, and import needs it", async () => {
    const a = await start(tempDir(), { locator: at("a") });
    const bDir = tempDir();
    const b = await start(bDir, { locator: at("b") });
    const { board } = await a.create();
    const to = await b.prepareImport(board);
    expect(to).toMatch(/^x25519:[A-Za-z0-9_-]{43}$/);
    expect(await b.prepareImport(board)).toBe(to);
    // The secret stays in a mode 0600 file (not checked on Windows).
    if (process.platform !== "win32") expect(statSync(join(bDir, `${board}.import`)).mode & 0o777).toBe(0o600);
    await expect(a.prepareImport(board)).rejects.toThrow(/already exists/);

    // A seal made for another home's key does not open here.
    const moved = await a.move(board, at("b")(board), SINK);
    await expect(b.import(board, moved.export, at("b")(board), moved.sealedSeed)).rejects.toBeInstanceOf(SealError);
    await expect(b.import(board, moved.export, at("b")(board))).rejects.toThrow(/sealed seed/);
    // A host with no import key for the board says so.
    const c = await start(tempDir(), { locator: at("b") });
    await expect(c.import(board, moved.export, at("b")(board), moved.sealedSeed)).rejects.toThrow(/prepareImport/);
    // The right seal opens.
    const resealed = await a.move(board, at("b")(board), to);
    expect(await b.import(board, resealed.export, at("b")(board), resealed.sealedSeed)).toHaveProperty("board", board);
    expect(existsSync(join(bDir, `${board}.import`))).toBe(false);
    expect(existsSync(join(bDir, `${board}.key`))).toBe(true);
    if (process.platform !== "win32") expect(statSync(join(bDir, `${board}.sqlite`)).mode & 0o777).toBe(0o600);
  });

  test("the MCP endpoint answers a call to a moved board with 409 moved before the token check", async () => {
    const a = await start(tempDir(), { locator: at("a") });
    const { board } = await a.create();
    const live = (await a.create()).board;
    await a.move(board, at("b")(board), SINK);
    const handler = mcpHandler({ host: a, authenticate: (t) => (t === "good" ? "alice" : undefined) });
    const post = (body: unknown, token?: string) =>
      handler(
        new Request("http://x/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        }),
      );
    const call = (args: Record<string, unknown>, name = "inbox") => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    for (const token of [undefined, "bad", "good"]) {
      for (const body of [
        call({ board }),
        call({ envelope: message(board, "m1") }, "send"),
        [call({ board: live }), call({ board })],
      ]) {
        const res = await post(body, token);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: "moved", details: { home: at("b")(board) } });
      }
    }
    // Calls that name no moved board go on to the token check.
    expect((await post(call({ board: live }))).status).toBe(401);
    expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
  });

  test("the home route serves records without a token, 404 for an unknown board, 405 for other methods", async () => {
    const a = await start(tempDir(), { locator: at("a") });
    const { board } = await a.create();
    const route = homeHandler(a);
    const get = (path: string, method = "GET") => route(new Request(`http://x${path}`, { method }));

    const ok = (await get(`/boards/${board}/home`))!;
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/json");
    expect(await ok.text()).toBe(await a.home(board));
    const head = (await get(`/boards/${board}/home`, "HEAD"))!;
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const unknown = (await get("/boards/01ZZZZZZZZZZZZZZZZZZZZZZZZ/home"))!;
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "wrong_board" });
    expect((await get(`/boards/${board}/home`, "POST"))!.status).toBe(405);
    expect(await get("/mcp")).toBeUndefined();

    // A record that cannot be made: a fixed message, and the reason to onError.
    const errors: unknown[] = [];
    const failing = homeHandler(
      { home: async () => Promise.reject(new Error("no such table: meta in /srv/x.sqlite")) },
      { onError: (e, b) => errors.push([String(e), b]) },
    );
    const down = (await failing(new Request(`http://x/boards/${board}/home`)))!;
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: "unavailable", message: "home record unavailable" });
    expect(errors).toEqual([[expect.stringContaining("no such table"), board]]);

    // A moved board's record names its new home.
    await a.move(board, at("b")(board), SINK);
    const moved = (await get(`/boards/${board}/home`))!;
    expect(JSON.parse(await moved.text())).toMatchObject({ home: at("b")(board) });
  });
});
