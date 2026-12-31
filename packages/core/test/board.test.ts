// The board shell around the wasm core: calls made from inside a write, the
// answers it takes from admission policy, recovery after a core call throws,
// the arguments of `list_cards`, and the size limits on envelope text. Needs the release wasm build (see
// smoke.test.ts).

import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { Admission, type Rate } from "../src/admission";
import { Board, inWrite, type Options, type Policy, refuseBoardless, type Store } from "../src/board";
import { Core } from "../src/index";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
type Json = Record<string, unknown>;

let module: WebAssembly.Module;
beforeAll(async () => {
  if (present) module = await WebAssembly.compile(readFileSync(WASM));
});

const message = (id: string, payload: unknown = {}): Json => ({ v: 1, board: BOARD, message_id: id, recipient: "bob", kind: "message", payload });
const nested = { error: "reentrant_write", status: 500 };

function setup(policy: Partial<Policy> = {}, options: Options = {}) {
  const db = new Database(":memory:");
  // Set to break the next row the store returns, as a faulty binding would.
  const fault = { on: "" };
  const store: Store = {
    sql: (statement, params) => {
      if (fault.on && statement.includes(fault.on)) return [[]];
      return db.prepare(statement).values(...params) as ReturnType<Store["sql"]>;
    },
    transaction: (fn) => db.transaction(fn)(),
  };
  const core = Core.fromModule(module);
  const host: Policy = { now: () => 1_797_000_000_000, edge: () => true, admit: () => undefined, approve: () => ({ approval: "allow" }), ...policy };
  expect(core.call({ ...host, sql: () => [] }, { op: "open", board: BOARD, seed: "07".repeat(32) })).toHaveProperty("ok.key");
  const board = new Board(core, store, host, options);
  expect(board.init()).toEqual({ ok: {} });
  const count = (table = "messages") => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { board, core, count, fault };
}

describe.skipIf(!present)("a call made from inside a write", () => {
  test("is refused from a policy callback, and the write it is in commits", () => {
    const inner: Json[] = [];
    const finished: boolean[] = [];
    const { board, count } = setup({
      approve: () => {
        inner.push(board.send("alice", message("inner")), board.read({ op: "inbox", agent: "bob" }));
        return { approval: "allow" };
      },
      admission: { read: () => undefined, wake: () => undefined, pacer: () => ({ batch: 10, wait: () => 0, took: () => {} }), finish: (c) => finished.push(c) },
    });
    finished.length = 0;
    expect(board.send("alice", message("outer"))).toMatchObject({ ok: { seq: 1 } });
    expect(inner).toMatchObject([nested, nested]);
    expect(count()).toBe(1);
    // Admission heard of the send (and the two reads of the queue after it),
    // never of the refused calls, so the send's capacity is spent.
    expect(finished[0]).toBe(true);
    expect(finished.filter(Boolean)).toHaveLength(1);
    // The board works on.
    expect(board.send("alice", message("next"))).toMatchObject({ ok: { seq: 2 } });
  });

  test("is refused from beforeCommit, where the core has already answered", () => {
    const inner: Json[] = [];
    let id = 0;
    const { board, count } = setup({}, { beforeCommit: () => void (id++ === 0 && inner.push(board.send("alice", message("inner")))) });
    expect(board.send("alice", message("outer"))).toMatchObject({ ok: { seq: 1 } });
    expect(inner).toMatchObject([nested]);
    expect(count()).toBe(1);
  });

  test("a nested call straight to the core is refused too, and disturbs nothing", () => {
    const inner: Json[] = [];
    const { board, core } = setup({
      edge: () => {
        const other = { now: () => 0, edge: () => false, admit: () => 1, approve: () => ({ approval: "deny" as const }), sql: () => [] };
        inner.push(core.call(other, { op: "cascades_queued" }));
        return true;
      },
    });
    expect(board.send("alice", message("outer"))).toMatchObject({ ok: { seq: 1 } });
    expect(inner).toMatchObject([nested]);
  });

  test("onCommit runs after the write, so it may use the board", () => {
    const inner: Json[] = [];
    const { board } = setup({}, { onCommit: (c) => void (c.seq === 1 && inner.push(board.send("alice", message("from-commit")))) });
    expect(board.send("alice", message("outer"))).toMatchObject({ ok: { seq: 1 } });
    expect(inner).toMatchObject([{ ok: { seq: 2 } }]);
  });

  test("a write that threw leaves the board free", () => {
    let fail = true;
    const { board, count } = setup({}, {
      beforeCommit: () => {
        if (fail) throw new Error("index is down");
      },
    });
    expect(() => board.send("alice", message("m1"))).toThrow("index is down");
    fail = false;
    expect(board.send("alice", message("m1"))).toMatchObject({ ok: { seq: 1 } });
    expect(count()).toBe(1);
  });

  test("inWrite says so from every callback, after a nested write to another board too, and not from onCommit", () => {
    const seen: [string, boolean][] = [];
    const say = (at: string) => void seen.push([at, inWrite()]);
    const other = setup();
    const { board } = setup(
      {
        edge: () => (say("edge"), true),
        admit: () => void say("admit"),
        approve: () => {
          other.board.send("alice", message("elsewhere"));
          say("approve");
          return { approval: "allow" };
        },
      },
      { beforeCommit: () => say("beforeCommit"), onCommit: () => say("onCommit") },
    );
    seen.length = 0;
    expect(board.send("alice", message("m1"))).toHaveProperty("ok");
    expect(seen).toEqual([
      ["admit", true],
      ["edge", true],
      ["approve", true],
      ["beforeCommit", true],
      ["onCommit", false],
    ]);
    expect(inWrite()).toBe(false);
  });

  test("inWrite is over after a write that threw", () => {
    const { board } = setup({}, {
      beforeCommit: () => {
        throw new Error("index is down");
      },
    });
    expect(() => board.send("alice", message("m1"))).toThrow("index is down");
    expect(inWrite()).toBe(false);
  });
});

describe.skipIf(!present)("a cascade is paid for under the limit it was written under", () => {
  const five: Rate = { perSecond: 0.001, burst: 5 };
  /** Write 3 cascades from `before` on, a listener of the first putting `after` in force. How many of `five` are left. */
  function left(before: Rate | null, after: Rate | null): number {
    const now = () => 1_797_000_000_000;
    const admission = new Admission({ cascades: five }, now);
    const pacer = admission.pacer(BOARD);
    // The bucket is there, and full, before the limit is first turned off.
    expect(pacer.wait()).toBe(0);
    admission.replace({ cascades: before });
    const seqs: number[] = [];
    const { board } = setup({ now, admission }, {
      pacer,
      onCommit: (c) => {
        seqs.push(c.seq);
        if (c.seq === 6) admission.replace({ cascades: after });
      },
    });
    const send = (id: string, kind: string, card: Json, payload: Json) =>
      expect(board.send("alice", { v: 1, board: BOARD, message_id: id, recipient: "@board", kind, card, payload })).toHaveProperty("ok");
    send("p", "card.create", { id: "P" }, { title: "p" });
    for (const d of ["D1", "D2", "D3"]) send(d, "card.create", { id: d }, { title: d, prerequisites: [{ card: "P", on_failure: "cancel" }] });
    send("x", "card.transition", { id: "P", generation: 1 }, { to: "canceled" });
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    admission.replace({ cascades: five });
    let n = 0;
    for (; pacer.wait() === 0; n++) pacer.took();
    return n;
  }

  test("each costs one while the limit stays on, and nothing while it is off", () => {
    expect(left(five, five)).toBe(2);
    expect(left(null, null)).toBe(5);
  });

  test("the first still costs one when its listener turns the limit off", () => {
    expect(left(five, null)).toBe(4);
  });

  test("the first still costs nothing when its listener turns the limit on", () => {
    expect(left(null, five)).toBe(3);
  });
});

describe.skipIf(!present)("admission answers", () => {
  const cyclic: Json = {};
  cyclic.self = cyclic;
  const cases: [string, unknown, string][] = [
    ["null", null, "admission answer"],
    ["true", true, "admission answer"],
    ["an empty object", {}, "admission answer"],
    ["a promise", Promise.resolve(undefined), "admission answer"],
    ["a refusal with no delay", { limit: "writes" }, "admission answer"],
    ["an undefined delay", { retry_after_ms: undefined, limit: "writes" }, "retry_after_ms"],
    ["a NaN delay", { retry_after_ms: Number.NaN, limit: "writes" }, "retry_after_ms"],
    ["a delay as text", { retry_after_ms: "5" }, "retry_after_ms"],
    ["a negative delay", -1, "retry_after_ms"],
    ["part of a millisecond", 1.5, "retry_after_ms"],
    ["no end", Number.POSITIVE_INFINITY, "retry_after_ms"],
    ["a cycle for a limit", { retry_after_ms: 5, limit: cyclic }, "limit"],
    ["an empty limit", { retry_after_ms: 5, limit: "" }, "limit"],
  ];
  test.each(cases)("%s admits nothing", (_, answer, names) => {
    const { board, count } = setup({ admit: () => answer as undefined });
    expect(board.send("alice", message("m1"))).toEqual({ host_error: `host sent a malformed ${names}` });
    expect(count()).toBe(0);
  });

  test("undefined admits; a delay refuses, with or without the limit's name", () => {
    let answer: number | { retry_after_ms: number; limit: string } | undefined = 7;
    const { board } = setup({ admit: () => answer });
    expect(board.send("alice", message("m1"))).toMatchObject({ error: "rate_limited", details: { retry_after_ms: 7 } });
    answer = { retry_after_ms: 0, limit: "writes" };
    expect(board.send("alice", message("m1"))).toMatchObject({ error: "rate_limited", details: { retry_after_ms: 0, limit: "writes" } });
    answer = undefined;
    expect(board.send("alice", message("m1"))).toHaveProperty("ok");
  });

  test("another callback whose answer JSON cannot hold fails the write, not the core", () => {
    let ref: unknown = 1n;
    const { board } = setup({ approve: () => (ref === undefined ? { approval: "allow" } : { approval: "hold", ref: ref as string }) });
    expect(board.send("alice", message("m1"))).toHaveProperty("host_error");
    ref = undefined;
    expect(board.send("alice", message("m1"))).toHaveProperty("ok");
  });
});

describe.skipIf(!present)("a gate that denies", () => {
  const cyclic: Json = {};
  cyclic.self = cyclic;

  test("names its limit, or none, and the identical write is judged anew", () => {
    let answer: ReturnType<Policy["approve"]> = { approval: "deny" };
    const { board, count } = setup({ approve: () => answer });
    const denied = { error: "approval_denied", message: "the approval gate denied this write", status: 403 };
    expect(board.send("alice", message("m1"))).toStrictEqual(denied);
    for (const limit of ["open_approvals", "held_bytes", "other", "x".repeat(64)]) {
      answer = { approval: "deny", limit };
      expect(board.send("alice", message("m1"))).toStrictEqual({ ...denied, details: { limit } });
    }
    expect(count()).toBe(0);
    answer = { approval: "allow" };
    expect(board.send("alice", message("m1"))).toMatchObject({ ok: { seq: 1 } });
  });

  const names: [string, unknown][] = [
    ["undefined", undefined],
    ["null", null],
    ["a number", 7],
    ["a bigint", 1n],
    ["a cycle", cyclic],
    ["a function", () => "open_approvals"],
    ["an empty name", ""],
    ["65 bytes", "x".repeat(65)],
    ["22 characters of 3 bytes", "\u20ac".repeat(22)],
    ["a lone surrogate", "open\ud800"],
  ];
  test.each(names)("still denies with %s for a limit, and names none", (_, limit) => {
    const { board, count } = setup({ approve: () => ({ approval: "deny", limit: limit as string }) });
    const answer = board.send("alice", message("m1"));
    expect(answer).toMatchObject({ error: "approval_denied", status: 403 });
    expect(answer).not.toHaveProperty("details");
    expect(count()).toBe(0);
  });

  test.each([undefined, null, {}, "allow", { limit: "open_approvals" }, { approval: "no", limit: "open_approvals" }])("%p is no answer of a gate, and commits nothing", (answer: unknown) => {
    const { board, count } = setup({ approve: () => answer as ReturnType<Policy["approve"]> });
    expect(board.send("alice", message("m1"))).not.toHaveProperty("ok");
    expect(count()).toBe(0);
  });
});

describe.skipIf(!present)("after a core call throws", () => {
  test("the write rolls back, and the next one runs on the same board and key", () => {
    const { board, count, fault } = setup();
    const first = board.send("alice", message("m1")) as { ok: { receipt: string } };
    fault.on = "FROM messages m JOIN receipts";
    expect(() => board.send("alice", message("m2"))).toThrow();
    expect(count()).toBe(1);
    fault.on = "";
    const second = board.send("alice", message("m2")) as { ok: { receipt: string; seq: number } };
    expect(second.ok.seq).toBe(2);
    expect(JSON.parse(second.ok.receipt).key).toBe(JSON.parse(first.ok.receipt).key);
    expect(board.read({ op: "inbox", agent: "bob" })).toMatchObject({ ok: { items: [{ dseq: 1 }, { dseq: 2 }] } });
  });
});

describe.skipIf(!present)("list_cards", () => {
  test("a bad argument is refused with its path, never dropped", () => {
    const { board } = setup();
    const card = { v: 1, board: BOARD, message_id: "c1", recipient: "@board", kind: "card.create", card: { id: "T1" }, payload: { title: "one" } };
    expect(board.send("alice", card)).toHaveProperty("ok");
    const list = (query: Json) => board.read({ op: "list_cards", agent: "alice", ...query });
    const page = { ok: { cards: [{ id: "T1", state: "submitted", generation: 1, title: "one", owner: "alice" }] } };
    expect(list({})).toEqual(page);
    expect(list({ role: "owner", state: "submitted", after: "T0", limit: 1 })).toEqual(page);
    const bad: [string, unknown[]][] = [
      ["role", [5, null, "all", ""]],
      ["state", [null, 1, "lost"]],
      ["after", [1, null, "", "not a card"]],
      ["limit", ["5", null, 1.5, 0, 201]],
    ];
    for (const [path, values] of bad) {
      for (const value of values) expect(list({ [path]: value })).toMatchObject({ error: "bad_request", details: { path }, status: 400 });
    }
  });
});

describe.skipIf(!present)("envelope text", () => {
  const text = (payload: string) => `{"v":1,"board":"${BOARD}","message_id":"big","recipient":"bob","kind":"message","payload":${payload}}`;

  test("over 4 MiB is refused before it reaches the core, raw or parsed", () => {
    const { board, core, count } = setup();
    const call = core.call.bind(core);
    let calls = 0;
    core.call = (h, r) => (calls++, call(h, r));
    const large = { error: "too_large", details: { limit: 4_194_304 }, status: 413 };
    expect(board.send("alice", text("{}") + " ".repeat(4_194_304))).toMatchObject(large);
    // Counted in UTF-8 bytes, not characters.
    expect(board.send("alice", text(`{"p":"${"\u4e2d".repeat(1_398_102)}"}`))).toMatchObject(large);
    expect(board.send("alice", message("big", { p: "x".repeat(4_194_304) }))).toMatchObject(large);
    expect(board.forward("ed25519:x", "alice", text("{}") + " ".repeat(4_194_304))).toMatchObject(large);
    expect(calls).toBe(0);
    // Padding up to that is no reason to refuse.
    const small = text("{}");
    expect(board.send("alice", small + " ".repeat(4_194_304 - small.length))).toHaveProperty("ok");
    expect(count()).toBe(1);
  });

  test("a text far over the stored limit is refused without holding it as a value", () => {
    let memory: WebAssembly.Memory | undefined;
    const Instance = WebAssembly.Instance;
    WebAssembly.Instance = new Proxy(Instance, {
      construct: (target, args) => {
        const made = Reflect.construct(target, args) as WebAssembly.Instance;
        memory = made.exports.memory as WebAssembly.Memory;
        return made;
      },
    });
    let board: Board;
    try {
      ({ board } = setup());
    } finally {
      WebAssembly.Instance = Instance;
    }
    const before = memory!.buffer.byteLength;
    const nest = "[".repeat(28) + "]".repeat(28);
    const big = text(`{"p":[${Array(70_000).fill(nest).join(",")}]}`);
    expect(big.length).toBeGreaterThan(3_900_000);
    expect(board.send("alice", big)).toMatchObject({ error: "too_large", details: { limit: 262_144 }, status: 413 });
    // The text itself is copied in a few times; a parsed value would take
    // close to 200 MB.
    expect(memory!.buffer.byteLength - before).toBeLessThan(24 * 1024 * 1024);

    // Whitespace and escapes that the stored form drops do not count.
    const loose = text(`{ "p" : "${"\\u0061".repeat(200_000)}" ${" ".repeat(1_000_000)}}`);
    expect(board.send("alice", loose)).toHaveProperty("ok");
  });
});

describe("an envelope that names no board", () => {
  test("is refused for the first thing wrong with it, in the order of section 7 step 2", () => {
    const pad = { p: "x".repeat(262_144) };
    for (const [envelope, error] of [
      [{ x: Number.NaN }, "not_plain_json"],
      ['{"v":2,"v":2}', "not_plain_json"],
      [{ v: 2, payload: pad }, "unsupported_version"],
      ["[]", "unsupported_version"],
      [null, "unsupported_version"],
      [{ v: 1, payload: pad }, "too_large"],
      [{ v: 1 }, "bad_envelope"],
      ['{"v":1,"board":7}', "bad_envelope"],
      [" ".repeat(4_194_305), "too_large"],
    ] as [unknown, string][]) {
      expect(refuseBoardless(envelope)).toMatchObject({ error });
    }
  });
});
