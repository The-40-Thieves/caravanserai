// The memory an import takes: it follows the size of the export, not how
// many JSON values the messages hold. The core's memory never shrinks, so
// its size after the import is the peak. Needs the release wasm build (see
// smoke.test.ts).

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { Board, type Policy, type Store } from "../src/board";
import { Core } from "../src/index";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const HOME = `https://b.test/boards/${BOARD}`;
const MIB = 2 ** 20;

const policy: Policy = {
  now: () => 1_797_000_000_000,
  edge: () => true,
  admit: () => undefined,
  approve: () => ({ approval: "allow" }),
};

/** A fresh board and a reading of its core's memory. */
function open(module: WebAssembly.Module): { board: Board; memory: () => number } {
  const real = WebAssembly.Instance;
  let instance: WebAssembly.Instance | undefined;
  const wasm = WebAssembly as { Instance: unknown };
  wasm.Instance = function (...args: ConstructorParameters<typeof WebAssembly.Instance>) {
    instance = new real(...args);
    return instance;
  };
  let core: Core;
  try {
    core = Core.fromModule(module);
  } finally {
    wasm.Instance = real;
  }
  const db = new Database(":memory:");
  const store: Store = {
    sql: (statement, params) => db.query(statement).values(...params) as never,
    transaction: (fn) => db.transaction(fn)(),
  };
  expect(core.call({ ...policy, sql: store.sql }, { op: "open", board: BOARD, seed: "11".repeat(32) })).toHaveProperty("ok");
  const board = new Board(core, store, policy);
  expect(board.init()).toHaveProperty("ok");
  return { board, memory: () => (instance!.exports.memory as WebAssembly.Memory).buffer.byteLength };
}

/** The peak memory of importing 16 messages with this payload, and the export's size. */
function importOf(module: WebAssembly.Module, payload: unknown): { memory: number; size: number } {
  const from = open(module).board;
  for (let i = 0; i < 16; i++) {
    const e = { v: 1, board: BOARD, message_id: `m${i}`, kind: "message", recipient: "bob", payload };
    expect(from.send("alice", e)).toHaveProperty("ok");
  }
  expect(from.move(HOME)).toHaveProperty("ok");
  const text = JSON.stringify(from.exportBoard().ok);
  const to = open(module);
  expect(to.board.importBoard(text, HOME)).toHaveProperty("ok");
  return { memory: to.memory(), size: text.length };
}

describe.skipIf(!present)("import memory", () => {
  test("payloads of many small values cost no more than one message's worth over plain text", () => {
    const module = new WebAssembly.Module(readFileSync(WASM));
    const plain = importOf(module, { text: "x".repeat(250_000) });
    for (const item of [{ x: 0, y: 0 }, { "": 0 }]) {
      const count = Math.floor(250_000 / (JSON.stringify(item).length + 1));
      const dense = importOf(module, { items: Array(count).fill(item) });
      expect(dense.size).toBeGreaterThan(3.8 * MIB);
      expect(dense.memory).toBeLessThan(plain.memory + 16 * MIB);
    }
  }, 60_000);
});
