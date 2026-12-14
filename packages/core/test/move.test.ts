// Moving a board between two Bun hosts (spec section 12.4) and the home
// records they serve (12.3): the operator calls move(), import() and
// releaseKey(), and a moved board's refusals across a restart. Needs the
// release wasm build (see smoke.test.ts).

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../src/bun";
import { BoardHost, BoardRefused, type HostOptions } from "../src/host";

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
  const host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy: () => policy, onError: () => {}, ...more });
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

describe.skipIf(!present)("Bun host: moving boards", () => {
  test("a moved board refuses send, inbox, ack and ready with moved, also after a restart without its key", async () => {
    const dir = tempDir();
    const a = await start(dir, { locator: at("a") });
    const { board } = await a.create();
    expect(await a.send("alice", message(board, "m1"))).toHaveProperty("ok");
    const moved = await a.move(board, at("b")(board));
    expect(moved.seed?.length).toBe(32);
    await a.releaseKey(board);
    expect(existsSync(join(dir, `${board}.key`))).toBe(false);

    const refusal = { error: "moved", status: 409, details: { home: at("b")(board) } };
    const check = async (host: BoardHost) => {
      expect(await host.send("alice", message(board, "m2"))).toMatchObject(refusal);
      expect(await host.inbox(board, "bob")).toMatchObject(refusal);
      expect(await host.ack(board, "bob", "e", 1)).toMatchObject(refusal);
      expect(await host.ready(board, "bob")).toMatchObject(refusal);
      expect(await host.sweep(board)).toMatchObject(refusal);
      await expect(host.move(board, at("c")(board))).rejects.toBeInstanceOf(BoardRefused);
    };
    await check(a);

    await stop(a);
    const again = await start(dir, { locator: at("a") });
    expect(again.unavailable().size).toBe(0);
    expect(again.boards()).toContain(board);
    await check(again);
    expect(record(await again.home(board))).toMatchObject({ home: at("b")(board) });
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
    const moved = await a.move(board, at("b")(board));

    const wrong = `https://elsewhere.test/boards/${board}`;
    await expect(b.import(board, moved.export, wrong, moved.seed)).rejects.toBeInstanceOf(BoardRefused);
    expect(b.boards()).not.toContain(board);
    expect(readdirSync(bDir).filter((f) => f.startsWith(board))).toEqual([]);

    // Nothing is left over, so the same id imports cleanly at the right locator.
    expect(await b.import(board, moved.export, at("b")(board), moved.seed)).toMatchObject({ board, key });
    // A retry at the new home gets the original receipt, as a duplicate.
    expect(await b.send("alice", message(board, "m1"))).toEqual({ duplicate: first.ok.receipt });
    const next = (await b.send("alice", message(board, "m2"))) as { ok: { seq: number } };
    expect(next.ok.seq).toBe(3);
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
    const moved = await a.move(board, at("b")(board));
    const fromOld = await a.home(board);
    expect(fromOld).toBe(moved.record);
    expect(record(fromOld)).toMatchObject({ home: at("b")(board), since: 3, key });

    await b.import(board, moved.export, at("b")(board), moved.seed);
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
});
