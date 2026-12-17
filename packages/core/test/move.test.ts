// Moving a board between two Bun hosts (spec section 12.4) and the home
// records they serve (12.3): the operator calls move(), import() and
// releaseKey(), with the seed sealed to the new home's prepareImport() key (F-11), and a moved board's refusals across a restart. Needs the
// release wasm build (see smoke.test.ts).

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../src/bun";
import { homeHandler } from "../src/home";
import { BoardHost, BoardRefused, type HostOptions } from "../src/host";
import { mcpHandler } from "../src/mcp";
import { createSealKey, SealError } from "../src/seal";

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

    // A moved board's record names its new home.
    await a.move(board, at("b")(board), SINK);
    const moved = (await get(`/boards/${board}/home`))!;
    expect(JSON.parse(await moved.text())).toMatchObject({ home: at("b")(board) });
  });
});
