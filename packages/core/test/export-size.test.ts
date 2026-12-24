// The export size a move is checked against, compared with real exports of
// boards on bun:sqlite. Needs the release wasm build.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { testPolicy } from "@caravanserai/conformance/policy";
import { Board, type Store } from "../src/board";
import { exportSize } from "../src/export-size";
import { Core } from "../src/index";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);
const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

/** What the limit bounds: the export as UTF-8, or as RPC sends it (two bytes a unit once any is past Latin-1). */
const carried = (text: string) => Math.max(Buffer.byteLength(text), /[^\u0000-\u00ff]/.test(text) ? text.length * 2 : text.length);

describe.skipIf(!present)("exportSize", () => {
  for (const [what, text, once = ""] of [
    ["plain text", "x"],
    ["quotes and backslashes", '"\\'],
    ["control characters", "\u0001\n"],
    ["Latin-1", "é"],
    ["wide text", "字🙂"],
    // One wide character makes RPC send the whole export at two bytes a unit.
    ["plain text with one wide character", "x", "🙂"],
  ] as const) {
    test(`covers the real export and little more: ${what}`, () => {
      const db = new Database(":memory:");
      const store: Store = {
        sql: (s, p) => db.query(s).values(...p) as (string | number | null)[][],
        transaction: (fn) => db.transaction(fn)(),
      };
      const policy = testPolicy(() => undefined);
      const core = Core.fromModule(new WebAssembly.Module(readFileSync(WASM)));
      expect(core.call({ ...policy, sql: () => [] }, { op: "open", board: ID, seed: "11".repeat(32) })).toHaveProperty("ok");
      const board = new Board(core, store, policy);
      expect(board.init()).toHaveProperty("ok");
      const filler = text.repeat(4_000);
      for (let i = 0; i < 5; i++) {
        const base = { v: 1, board: ID, message_id: `m${i}` };
        expect(board.send("alice", { ...base, recipient: "bob", kind: "message", payload: { filler: i ? filler : filler + once } })).toHaveProperty("ok");
        const card = { ...base, message_id: `c${i}`, recipient: "@board", kind: "card.create", card: { id: `C${i}` } };
        expect(board.send("alice", { ...card, payload: { title: text.repeat(20), body: { filler } } })).toHaveProperty("ok");
      }
      const size = exportSize((sql) => store.sql(sql, []), Number.MAX_SAFE_INTEGER);
      const to = `https://b.home.test/boards/${ID}`;
      expect(board.move(to)).toHaveProperty("ok");
      const real = carried(JSON.stringify(board.exportBoard().ok));
      expect(size).toBeGreaterThanOrEqual(real);
      expect(size).toBeLessThan(real * 1.2 + 8_192);
    });
  }

  test("stops reading once the size is over the limit", () => {
    let read = 0;
    const rows = function* () {
      for (; ; read++) yield ["x".repeat(1_000)];
    };
    expect(exportSize(rows, 50_000)).toBeGreaterThan(50_000);
    expect(read).toBeLessThan(60);
  });
});
