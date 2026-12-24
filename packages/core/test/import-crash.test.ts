// An import that a crash cut short (spec section 12.4 step 4): the next
// start never serves a board whose import has not committed, and repeating
// the import with the same seal works. The crash is a child process that
// exits without cleaning up. Needs the release wasm build.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardHost, fileKeys, type HostOptions, type KeyStore } from "../src/host";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "caravanserai-import-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

const at = (name: string) => (board: string) => `https://${name}.test/boards/${board}`;

async function start(dir: string, name: string, more: Partial<HostOptions> = {}): Promise<BoardHost> {
  const host = await BoardHost.start({
    dir,
    wasm: readFileSync(WASM),
    locator: at(name),
    warn: () => {},
    onError: () => {},
    policy: () => ({ now: () => Date.now(), edge: () => true, admit: () => undefined, approve: () => ({ approval: "allow" }) }),
    ...more,
  });
  cleanup.push(() => host.close());
  return host;
}

const message = (board: string, id: string) => ({ v: 1, board, message_id: id, recipient: "bob", kind: "message", payload: {} });

/** A board with one message, moved from home a to the home that will use `dir`. */
async function moved(dir: string) {
  const a = await start(tempDir(), "a");
  const { board } = await a.create();
  const first = (await a.send("alice", message(board, "m1"))) as { ok: { receipt: string } };
  const b = await start(dir, "b");
  const locator = at("b")(board);
  const { export: exportText, sealedSeed } = await a.move(board, locator, await b.prepareImport(board));
  await b.close();
  return { board, locator, exportText, sealedSeed: sealedSeed!, receipt: first.ok.receipt };
}

function crash(dir: string, input: Record<string, string>, point: string): void {
  const file = join(tempDir(), "input.json");
  writeFileSync(file, JSON.stringify(input));
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "fixture", "import-crash.ts"), dir, Bun.fileURLToPath(WASM), file, point]);
  expect([r.exitCode, r.stderr.toString()]).toEqual([9, ""]);
}

const filesOf = (dir: string, board: string) => readdirSync(dir).filter((f) => f.startsWith(board));

describe.skipIf(!present)("an import cut short by a crash", () => {
  // A key that is whole may not be the import's own, so it stays, and with it
  // the marker that lets the repeated import take it as its own.
  for (const [point, kept] of [
    ["before key", ["import"]],
    ["partial key", ["import"]],
    ["after key", ["import", "importing", "key"]],
    ["before commit", ["import", "importing", "key"]],
  ] as const) {
    test(`${point}: nothing is served, no store is left, and the import can be repeated`, async () => {
      const dir = tempDir();
      const input = await moved(dir);
      crash(dir, input, point);
      const b = await start(dir, "b");
      expect(b.boards()).toEqual([]);
      expect(b.unavailable().size).toBe(0);
      expect(await b.send("alice", message(input.board, "m2"))).toMatchObject({ error: "wrong_board" });
      expect(filesOf(dir, input.board).sort()).toEqual(kept.map((suffix) => `${input.board}.${suffix}`));

      await b.import(input.board, input.exportText, input.locator, input.sealedSeed);
      expect(await b.send("alice", message(input.board, "m1"))).toEqual({ duplicate: input.receipt });
      expect(await b.send("alice", message(input.board, "m2"))).toMatchObject({ ok: { seq: 3 } });
      expect(filesOf(dir, input.board).filter((f) => !f.includes("sqlite"))).toEqual([`${input.board}.key`]);
    });
  }

  test("every start warns of a seed a cut-short import left, until the import is repeated", async () => {
    const dir = tempDir();
    const input = await moved(dir);
    crash(dir, input, "after key");
    const seed = readFileSync(join(dir, `${input.board}.key`), "utf8").trim();
    const warned: [string, { board: string }][] = [];
    const warn = (message: string, context: { board: string }) => void warned.push([message, context]);
    for (let i = 1; i <= 2; i++) {
      const b = await start(dir, "b", { warn });
      expect(warned).toHaveLength(i);
      await b.close();
    }
    const [message, context] = warned[0]!;
    expect(context).toEqual({ board: input.board });
    expect(message).toContain(`import("${input.board}")`);
    expect(message).toContain(`${input.board}.import`);
    expect(message).not.toContain(seed);

    // Neither a `warn` nor an `onError` that throws keeps the host from starting.
    const during: string[] = [];
    const broken = () => {
      throw new Error("logger down");
    };
    const b = await start(dir, "b", {
      warn: broken,
      onError: (_, c) => {
        during.push(c.during);
        broken();
      },
    });
    expect(during).toEqual(["warn"]);
    expect(b.unavailable().size).toBe(0);
    await b.import(input.board, input.exportText, input.locator, input.sealedSeed);
    await b.close();
    warned.length = 0;
    expect((await start(dir, "b", { warn })).boards()).toEqual([input.board]);
    expect(warned).toEqual([]);
  });

  test("a cut-short import that left no whole seed gives no warning", async () => {
    const dir = tempDir();
    crash(dir, await moved(dir), "partial key");
    const warned: string[] = [];
    await start(dir, "b", { warn: (m) => void warned.push(m) });
    expect(warned).toEqual([]);
  });

  test("after the commit: the import is finished at the next start", async () => {
    const dir = tempDir();
    const input = await moved(dir);
    crash(dir, input, "after commit");
    const b = await start(dir, "b");
    expect(b.boards()).toEqual([input.board]);
    expect(await b.send("alice", message(input.board, "m1"))).toEqual({ duplicate: input.receipt });
    expect(await b.send("alice", message(input.board, "m2"))).toMatchObject({ ok: { seq: 3 } });
    expect(filesOf(dir, input.board).filter((f) => !f.includes("sqlite"))).toEqual([`${input.board}.key`]);
  });

  test("a custom key store is cleaned up through its own remove, and an unfinished import it cannot clean is not served", async () => {
    const dir = tempDir();
    const input = await moved(dir);
    crash(dir, input, "partial key");
    const files = fileKeys(dir);
    let locked = true;
    const removed: string[] = [];
    const keys: KeyStore = {
      ...files,
      remove(board) {
        if (locked) throw new Error("key store is locked");
        removed.push(board);
        files.remove(board);
      },
    };
    const stuck = await start(dir, "b", { keys });
    expect(stuck.boards()).toEqual([]);
    expect([...stuck.unavailable().keys()]).toEqual([input.board]);
    expect(await stuck.send("alice", message(input.board, "m2"))).toHaveProperty("host_error");
    await stuck.close();

    locked = false;
    const b = await start(dir, "b", { keys });
    expect(removed).toEqual([input.board]);
    expect(b.unavailable().size).toBe(0);
    await b.import(input.board, input.exportText, input.locator, input.sealedSeed);
    expect(await b.send("alice", message(input.board, "m1"))).toEqual({ duplicate: input.receipt });
  });

  test("a start keeps a whole key it did not write", async () => {
    // A host dies in its import before it writes a key. Its replacement, on
    // the same key store, takes the board in; then the first host starts.
    const dir = tempDir();
    const keys = fileKeys(tempDir());
    const a = await start(tempDir(), "a");
    const { board } = await a.create();
    const locator = at("b")(board);
    const first = await start(dir, "b", { keys });
    const { export: exportText, sealedSeed } = await a.move(board, locator, await first.prepareImport(board));
    await first.close();
    crash(dir, { board, locator, exportText, sealedSeed: sealedSeed! }, "before key");

    const taken = tempDir();
    const second = await start(taken, "b", { keys });
    const again = await a.move(board, locator, await second.prepareImport(board));
    await second.import(board, again.export, locator, again.sealedSeed);
    await a.releaseKey(board);

    expect((await start(dir, "b", { keys })).boards()).toEqual([]);
    await second.close();
    const back = await start(taken, "b", { keys });
    expect(back.unavailable().size).toBe(0);
    expect(await back.send("alice", message(board, "m1"))).toHaveProperty("ok");
  });

  test("a key store that cannot answer at the start loses no key", async () => {
    const dir = tempDir();
    const input = await moved(dir);
    crash(dir, input, "after key");
    const files = fileKeys(dir);
    let down = true;
    const keys: KeyStore = {
      ...files,
      load(board) {
        if (down) throw new Error("key store unreachable");
        return files.load(board);
      },
    };
    const stuck = await start(dir, "b", { keys });
    expect([...stuck.unavailable().keys()]).toEqual([input.board]);
    await stuck.close();
    expect(files.load(input.board)).toBeDefined();
    down = false;
    const b = await start(dir, "b", { keys });
    await b.import(input.board, input.exportText, input.locator, input.sealedSeed);
    expect(await b.send("alice", message(input.board, "m1"))).toEqual({ duplicate: input.receipt });
  });

  test("a repeated import refuses a key that is not the board's, and one refused keeps the key it found", async () => {
    const dir = tempDir();
    const input = await moved(dir);
    crash(dir, input, "after key");
    const seed = readFileSync(join(dir, `${input.board}.key`), "utf8");
    const b = await start(dir, "b");
    await expect(b.import(input.board, "{}", input.locator, input.sealedSeed)).rejects.toThrow(/refused/);
    expect(readFileSync(join(dir, `${input.board}.key`), "utf8")).toBe(seed);

    writeFileSync(join(dir, `${input.board}.key`), `${"07".repeat(32)}\n`);
    await expect(b.import(input.board, input.exportText, input.locator, input.sealedSeed)).rejects.toThrow(/already has a key/);
    expect(readFileSync(join(dir, `${input.board}.key`), "utf8")).toBe(`${"07".repeat(32)}\n`);

    writeFileSync(join(dir, `${input.board}.key`), seed);
    await b.import(input.board, input.exportText, input.locator, input.sealedSeed);
    expect(filesOf(dir, input.board).filter((f) => !f.includes("sqlite"))).toEqual([`${input.board}.key`]);
  });

  test("an import never touches a key the store already had", async () => {
    const dir = tempDir();
    const input = await moved(dir);
    // A key store shared with the old home, say, that still holds its copy.
    const held = new Uint8Array(32).fill(7);
    let removes = 0;
    const keys: KeyStore = {
      create() {
        throw new Error("already has a key");
      },
      load: () => held,
      remove: () => void removes++,
    };
    const b = await start(dir, "b", { keys });
    await expect(b.import(input.board, input.exportText, input.locator, input.sealedSeed)).rejects.toThrow(/already has a key/);
    await b.close();
    await start(dir, "b", { keys });
    expect(removes).toBe(0);
    expect(filesOf(dir, input.board)).toEqual([`${input.board}.import`]);
  });

  test("a key store shared with the old home is refused: releaseKey() there would delete the only seed", async () => {
    const keys = fileKeys(tempDir());
    const a = await start(tempDir(), "a", { keys });
    const { board } = await a.create();
    const b = await start(tempDir(), "b", { keys });
    const locator = at("b")(board);
    const moved = await a.move(board, locator, await b.prepareImport(board));
    await expect(b.import(board, moved.export, locator, moved.sealedSeed)).rejects.toThrow(/already has a key/);
  });

  test("a refused import whose clean-up fails is cleaned up by the next call that needs the id", async () => {
    const dir = tempDir();
    const input = await moved(dir);
    const files = fileKeys(dir);
    let locked = true;
    const keys: KeyStore = {
      ...files,
      remove(board) {
        if (locked) throw new Error("key store is locked");
        files.remove(board);
      },
    };
    const errors: unknown[] = [];
    const b = await start(dir, "b", { keys, onError: (e, { during }) => errors.push([String(e), during]) });
    // The refusal is what the caller sees; the failed clean-up is reported.
    await expect(b.import(input.board, "{}", input.locator, input.sealedSeed)).rejects.not.toThrow(/locked/);
    expect(errors).toEqual([["Error: key store is locked", "import"]]);
    await expect(b.create(input.board)).rejects.toThrow(/locked/);
    locked = false;
    await b.import(input.board, input.exportText, input.locator, input.sealedSeed);
    expect(await b.send("alice", message(input.board, "m1"))).toEqual({ duplicate: input.receipt });
    expect(filesOf(dir, input.board).filter((f) => !f.includes("sqlite"))).toEqual([`${input.board}.key`]);
  });

  test("a refused import leaves only the import key", async () => {
    const dir = tempDir();
    const input = await moved(dir);
    const b = await start(dir, "b");
    await expect(b.import(input.board, "{}", input.locator, input.sealedSeed)).rejects.toThrow();
    expect(filesOf(dir, input.board)).toEqual([`${input.board}.import`]);
    await b.import(input.board, input.exportText, input.locator, input.sealedSeed);
    expect(b.boards()).toEqual([input.board]);
  });
});
