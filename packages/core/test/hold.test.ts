// An `inbox` call that waits (hold.ts): the pieces both hosts share, the Bun
// host that holds the call, and the MCP endpoint that asks for the token again
// after the wait. The host part needs the release wasm build.

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Admission, type HostLimits } from "../src/admission";
import { Holds, nothingNew, type Timers } from "../src/hold";
import { BoardHost, type HostOptions } from "../src/host";
import { type McpOptions, mcpHandler, type Verified } from "../src/mcp";
import { createSealKey } from "../src/seal";
import type { InboxWait } from "../src/tools";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

/** Timers that go off only when the test says so. */
function fakeTimers() {
  let id = 0;
  const pending = new Map<number, { ms: number; fn: () => void }>();
  const timers: Timers = {
    set(fn, ms) {
      pending.set(++id, { ms, fn });
      return id;
    },
    clear: (h) => void pending.delete(h as number),
  };
  return {
    timers,
    /** The time of each timer that is set, oldest first. */
    set: () => [...pending.values()].map((p) => p.ms),
    /** Let the timers of `ms` go off. */
    fire(ms: number) {
      for (const [k, p] of [...pending]) if (p.ms === ms && pending.delete(k)) p.fn();
    },
  };
}

/** Whether `promise` settles without anything more happening. */
const settled = (promise: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    Bun.sleep(20).then(() => false),
  ]);

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  setSystemTime();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe("nothingNew", () => {
  const store = (newest: number) => ({ sql: () => [[newest]] });
  const page = (cursor: number) => ({ ok: { cursor, items: [] } });

  test("compares the newest delivery with the cursor and what the caller has seen", () => {
    expect(nothingNew(store(0), "bob", page(0))).toBe(true);
    expect(nothingNew(store(5), "bob", page(5))).toBe(true);
    expect(nothingNew(store(5), "bob", page(4))).toBe(false);
    expect(nothingNew(store(5), "bob", page(0), 4)).toBe(false);
    expect(nothingNew(store(5), "bob", page(0), 5)).toBe(true);
    expect(nothingNew(store(5), "bob", page(5), 2)).toBe(true);
    expect(nothingNew(store(5), "bob", page(0), 2 ** 53 - 1)).toBe(true);
  });

  test("a refusal is never waited on", () => {
    expect(nothingNew(store(0), "bob", { error: "rate_limited" })).toBe(false);
  });
});

describe("Holds", () => {
  test("a wait ends with a delivery to its agent, its time, its signal or its board, and leaves no timer", async () => {
    const time = fakeTimers();
    const holds = new Holds(time.timers);
    const stop = new AbortController();
    const waits = {
      delivery: holds.hold("A", "bob", { ms: 1 })!,
      time: holds.hold("A", "carol", { ms: 2 })!,
      signal: holds.hold("A", "dave", { ms: 3, signal: stop.signal })!,
      board: holds.hold("B", "bob", { ms: 4 })!,
    };
    const over = async () => Object.fromEntries(await Promise.all(Object.entries(waits).map(async ([k, p]) => [k, await settled(p)])));
    expect(await over()).toEqual({ delivery: false, time: false, signal: false, board: false });
    holds.end("A", "bob");
    expect(await over()).toEqual({ delivery: true, time: false, signal: false, board: false });
    time.fire(2);
    expect(await over()).toEqual({ delivery: true, time: true, signal: false, board: false });
    stop.abort();
    expect(await over()).toEqual({ delivery: true, time: true, signal: true, board: false });
    holds.endBoard("B");
    expect(await over()).toEqual({ delivery: true, time: true, signal: true, board: true });
    expect(time.set()).toEqual([]);
  });

  test("past its limit an agent's oldest call ends, and no other agent's", async () => {
    const holds = new Holds(fakeTimers().timers);
    const two = (held: number) => held < 2;
    const other = holds.hold("A", "carol", { ms: 1 }, two)!;
    const elsewhere = holds.hold("B", "bob", { ms: 1 }, two)!;
    const calls = [1, 2, 3].map(() => holds.hold("A", "bob", { ms: 1 }, two)!);
    expect(await Promise.all([...calls, other, elsewhere].map(settled))).toEqual([true, false, false, false, false]);
    // A limit that was lowered meanwhile holds from the next call on.
    const last = holds.hold("A", "bob", { ms: 1 }, (held) => held < 1)!;
    expect(await Promise.all([...calls, last].map(settled))).toEqual([true, true, true, false]);
    // One that allows none at all.
    expect(holds.hold("A", "bob", { ms: 1 }, () => false)).toBeUndefined();
    expect(await settled(last)).toBe(true);
    holds.stop();
  });

  test("holds nothing for a caller that has left, or once it is stopped", async () => {
    const holds = new Holds(fakeTimers().timers);
    expect(holds.hold("A", "bob", { ms: 1, signal: AbortSignal.abort() })).toBeUndefined();
    const call = holds.hold("A", "bob", { ms: 1 })!;
    holds.stop();
    await call;
    expect(holds.hold("A", "bob", { ms: 1 })).toBeUndefined();
  });
});

const EDGES = new Set(["alice bob message", "alice carol message", ...["card.create", "card.claim", "card.heartbeat"].flatMap((k) => [`alice @board ${k}`, `bob @board ${k}`])]);

/** A host whose waits end when the test fires `time`, and what its reads cost. */
async function start(more: { admission?: HostLimits; now?: () => number; host?: Partial<HostOptions> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "caravanserai-hold-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const time = fakeTimers();
  const admission = more.admission ?? new Admission({ readsPerAgent: null });
  let reads = 0;
  const read = admission.read.bind(admission);
  admission.read = (b, a) => (reads++, read(b, a));
  const host = await BoardHost.start({
    dir,
    wasm: readFileSync(WASM),
    policy: () => ({ now: more.now ?? Date.now, edge: (s, r, k) => EDGES.has(`${s} ${r} ${k}`), admit: () => undefined, approve: () => ({ approval: "allow" }), admission }),
    timers: time.timers,
    onError: () => {},
    warn: () => {},
    ...more.host,
  });
  cleanup.push(() => host.close());
  const { board } = await host.create();
  let sent = 0;
  return {
    host,
    board,
    time,
    /** How many reads the limits were asked for since the last look. */
    reads: () => [reads, (reads = 0)][0]!,
    send: (recipient = "bob", payload: unknown = {}) => host.send("alice", { v: 1, board, message_id: `m${++sent}`, recipient, kind: "message", payload }),
    /** An `inbox` call that waits, once the host has it held. */
    async held(ms: number, wait: Partial<InboxWait> = {}, agent = "bob", limit?: number) {
      const before = time.set().filter((t) => t === ms).length;
      const call = host.inbox(board, agent, limit, { ms, ...wait });
      for (let i = 0; time.set().filter((t) => t === ms).length === before; i++) {
        if (i > 200) throw new Error(`not held: ${JSON.stringify(await call)}`);
        await Bun.sleep(1);
      }
      // Not in an object of its own, a promise here would be waited for.
      return { call };
    },
  };
}

const ids = (page: unknown) => (page as { ok: { items: { envelope: { message_id: string } }[] } }).ok.items.map((i) => i.envelope.message_id);

describe.skipIf(!present)("the Bun host", () => {
  test("holds a call that finds nothing, and answers it with the delivery that ends it", async () => {
    const { host, board, time, send, held, reads } = await start();
    const { call } = await held(50_000);
    // A delivery to somebody else is none of its business.
    await send("carol");
    expect(await settled(call)).toBe(false);
    await send();
    const page = await call;
    expect(ids(page)).toEqual(["m2"]);
    expect(page).toEqual(await host.inbox(board, "bob"));
    expect([time.set(), reads()]).toEqual([[], 3]);
  });

  test("answers at once, with one read, when there is something new", async () => {
    const { host, board, send, reads } = await start();
    await send();
    expect(ids(await host.inbox(board, "bob", undefined, { ms: 50_000 }))).toEqual(["m1"]);
    expect(reads()).toBe(1);
  });

  test("a wait that runs out is answered like a call that did not wait", async () => {
    const { host, board, time, held } = await start();
    const { call } = await held(700);
    time.fire(700);
    expect(await call).toEqual(await host.inbox(board, "bob"));
  });

  test("`seen` says what is old, and never leaves an item out", async () => {
    const { host, board, time, send, held } = await start();
    for (let i = 0; i < 3; i++) await send();
    expect(ids(await host.inbox(board, "bob", undefined, { ms: 9, seen: 2 }))).toEqual(["m1", "m2", "m3"]);
    for (const [ms, seen] of [[11, 3], [12, 2 ** 53 - 1]] as const) {
      const { call } = await held(ms, { seen });
      time.fire(ms);
      expect(ids(await call)).toEqual(["m1", "m2", "m3"]);
    }
    const { call } = await held(13, { seen: 3 });
    await send();
    expect(ids(await call)).toEqual(["m1", "m2", "m3", "m4"]);
    // A cursor above `seen` counts instead of it.
    const { epoch } = ((await host.inbox(board, "bob")) as { ok: { epoch: string } }).ok;
    await host.ack(board, "bob", epoch, 4);
    const after = await held(14, { seen: 1 });
    time.fire(14);
    expect(ids(await after.call)).toEqual([]);
  });

  test("a page with no room for what is new is given at once", async () => {
    const { host, board, send } = await start();
    await send();
    await send();
    // The page ends at 1, which the caller has seen, and 2 is new.
    expect(ids(await host.inbox(board, "bob", 1, { ms: 50_000, seen: 1 }))).toEqual(["m1"]);
  });

  test("a delivery queued beside the call is never missed", async () => {
    const { host, board, send } = await start();
    const [, after] = await Promise.all([send(), host.inbox(board, "bob", undefined, { ms: 50_000 })]);
    expect(ids(after)).toEqual(["m1"]);
    const [before] = await Promise.all([host.inbox(board, "bob", undefined, { ms: 50_000, seen: 1 }), send()]);
    expect(ids(before)).toEqual(["m1", "m2"]);
  });

  test("a delivery ends the wait of every session of the agent, and an ack ends none", async () => {
    const { host, board, send, held } = await start();
    await send();
    const calls = [await held(21, { seen: 1 }), await held(22, { seen: 1 })].map((h) => h.call);
    const { epoch } = ((await host.inbox(board, "bob")) as { ok: { epoch: string } }).ok;
    await host.ack(board, "bob", epoch, 1);
    expect(await Promise.all(calls.map(settled))).toEqual([false, false]);
    await send();
    expect((await Promise.all(calls)).map(ids)).toEqual([["m2"], ["m2"]]);
  });

  test("the end of a lease ends the wait of the card's owner", async () => {
    let now = Date.now();
    const { host, board, held, time } = await start({ now: () => now });
    const act = (id: string, kind: string, card: object, payload: unknown) => host.send("bob", { v: 1, board, message_id: id, kind, card: { id: "T1", ...card }, recipient: "@board", payload });
    await act("c", "card.create", {}, { title: "build" });
    expect(await act("k", "card.claim", { generation: 1 }, { lease_ms: 60_000 })).toHaveProperty("ok");
    const { call } = await held(31);
    expect(await act("h", "card.heartbeat", { lease_epoch: 1 }, { lease_ms: 60_000 })).toHaveProperty("ok");
    expect(await settled(call)).toBe(false);
    now += 60_001;
    for (const ms of time.set()) if (ms !== 31) time.fire(ms);
    expect(((await call) as { ok: { items: object[] } }).ok.items).toEqual([expect.objectContaining({ envelope: expect.objectContaining({ kind: "card.expire" }) })]);
  });

  test("a fourth call ends the oldest of an agent with an ordinary page, and wake streams do not count", async () => {
    const { host, board, held, send } = await start();
    const socket = () => ({ send() {}, close() {} });
    for (let i = 0; i < 4; i++) expect(await host.openWake(board, "bob", socket(), undefined)).toBeUndefined();
    const calls = [await held(41), await held(42), await held(43)].map((h) => h.call);
    expect(await Promise.all(calls.map(settled))).toEqual([false, false, false]);
    calls.push((await held(44)).call);
    expect(await calls[0]).toEqual(await host.inbox(board, "bob"));
    expect(await Promise.all(calls.map(settled))).toEqual([true, false, false, false]);
    await send();
    expect((await Promise.all(calls.slice(1))).map(ids)).toEqual([["m1"], ["m1"], ["m1"]]);
  });

  test("a limiter without `hold` sets no limit", async () => {
    const admission: HostLimits = new Admission({ readsPerAgent: null });
    admission.hold = undefined;
    const { held, host } = await start({ admission });
    const calls = [];
    for (let ms = 51; ms < 57; ms++) calls.push((await held(ms)).call);
    expect(await Promise.all(calls.map(settled))).toEqual(calls.map(() => false));
    host.endHolds();
    await Promise.all(calls);
  });

  test("both reads count against the read limit, and the second may be refused", async () => {
    const { held, send } = await start({ admission: new Admission({ readsPerAgent: { perSecond: 0.001, burst: 1 } }) });
    const { call } = await held(61);
    await send();
    expect(await call).toMatchObject({ error: "rate_limited" });
  });

  test("a board that moves ends its waits with `moved`", async () => {
    const { host, board, held } = await start({ host: { locator: (b) => `https://a.test/boards/${b}` } });
    const { call } = await held(71);
    await host.move(board, `https://b.test/boards/${board}`, (await createSealKey()).publicKey);
    expect(await call).toMatchObject({ error: "moved" });
  });

  test("endHolds answers every call that waits, and holds none after it", async () => {
    const { host, board, held, time } = await start();
    const { call } = await held(81);
    host.endHolds();
    expect(await call).toEqual(await host.inbox(board, "bob", undefined, { ms: 82 }));
    expect(time.set()).toEqual([]);
  });

  test("close leaves no call open", async () => {
    const { host, held } = await start();
    const { call } = await held(91);
    // The host reads no more, so the call fails.
    call.catch(() => {});
    await host.close();
    expect(await settled(call)).toBe(true);
  });

  test("a signal ends the wait, and the check is asked after one and when the signal came first", async () => {
    const { host, board, held, reads } = await start();
    const left = new AbortController();
    let asked = 0;
    let refusal: Record<string, unknown> | undefined;
    const check = async () => (asked++, refusal);
    const { call } = await held(101, { signal: left.signal, check });
    left.abort();
    expect(await call).toHaveProperty("ok");
    expect([asked, reads()]).toEqual([1, 2]);
    // Not held: the signal has fired already. The token may be what ended.
    expect(await host.inbox(board, "bob", undefined, { ms: 101, signal: left.signal, check })).toHaveProperty("ok");
    expect([asked, reads()]).toEqual([2, 1]);
    refusal = { error: "unauthenticated" };
    expect(await host.inbox(board, "bob", undefined, { ms: 101, signal: left.signal, check })).toEqual(refusal);
    expect([asked, reads()]).toEqual([3, 1]);
    const refused = await held(102, { check });
    host.endHolds();
    expect(await refused.call).toEqual({ error: "unauthenticated" });
    expect([asked, reads()]).toEqual([4, 1]);
    // Not held for another reason: an ordinary answer.
    expect(await host.inbox(board, "bob", undefined, { ms: 103, check })).toHaveProperty("ok");
    expect([asked, reads()]).toEqual([4, 1]);
  });
});

describe.skipIf(!present)("the MCP endpoint of a Bun host", () => {
  /** `inbox` over HTTP on a real server, whose token check the test can change. */
  async function serve(first: Verified | undefined = { agent: "bob" }, options: Partial<McpOptions> = {}) {
    const s = await start();
    const state = { answer: first as Verified | undefined | Error, asked: 0 };
    const errors: [string, string][] = [];
    const authenticate = async () => {
      state.asked++;
      if (state.answer instanceof Error) throw state.answer;
      return state.answer;
    };
    const handle = mcpHandler({ host: s.host, authenticate, onError: (e, during) => errors.push([String(e), during]), ...options } as McpOptions);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle });
    cleanup.push(() => server.stop(true));
    const request = async (body: object, signal?: AbortSignal) => {
      const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer t", "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(body),
        signal,
      });
      return { status: res.status, text: await res.text() };
    };
    const tool = (id: number, name: string, args: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const post = (args: object, signal?: AbortSignal) => request(tool(1, "inbox", { board: s.board, ...args }), signal);
    /** What `make` asks for, once the host holds `calls` more of its calls. */
    const held = async <T>(make: () => Promise<T>, calls = 1) => {
      const before = s.time.set().length;
      const call = make();
      for (const end = performance.now() + 30_000; s.time.set().length < before + calls; await Bun.sleep(2)) {
        if (performance.now() > end) throw new Error("not held");
      }
      return { call };
    };
    /** A call that waits, once it is held. */
    const waiting = (ms: number, signal?: AbortSignal) => held(() => post({ wait_ms: ms }, signal));
    /** Calls in one request, once `waits` of them are held. The answer is by their place in it. */
    const batch = (calls: [name: string, args: object][], waits: number) =>
      held(async () => {
        const { text } = await request(calls.map(([name, args], i) => tool(i, name, args)));
        const answers = JSON.parse(text) as { id: number; result: { structuredContent: object } }[];
        return calls.map((_, i) => answers.find((a) => a.id === i)!.result.structuredContent);
      }, waits);
    return { ...s, state, errors, post, waiting, batch };
  }
  const result = ({ text }: { text: string }) => JSON.parse(text).result;
  /** Not `retry` `no`: the call after it meets the token check itself, and there a client renews its token. */
  const REFUSED = { error: "unauthenticated", message: "token refused after the wait: send the same call again", details: { retry: "same" } };

  test("a held call costs one more token check, any other none", async () => {
    const { state, post, waiting, send } = await serve();
    await post({});
    expect(state.asked).toBe(1);
    const { call } = await waiting(1_000);
    await send();
    expect(result(await call)).toMatchObject({ structuredContent: { items: [{ envelope: { message_id: "m1" } }] } });
    expect(state.asked).toBe(3);
    await post({ wait_ms: 1_000 });
    expect(state.asked).toBe(4);
  });

  test("a token that is no longer good for the caller at the end of the wait gets no page", async () => {
    const { state, waiting, send, host, board, errors } = await serve();
    /** What the call gets when the check says `answer` at the end of its wait. */
    const after = async (answer: Verified | undefined) => {
      state.answer = { agent: "bob" };
      const { call } = await waiting(1_000);
      state.answer = answer;
      const { ok } = (await send("bob", { text: "for bob only" })) as { ok: { seq: number } };
      const got = await call;
      const { epoch } = ((await host.inbox(board, "bob")) as { ok: { epoch: string } }).ok;
      await host.ack(board, "bob", epoch, ok.seq);
      return got;
    };
    for (const answer of [undefined, { agent: "carol" }, { agent: "bob", expiresAt: Date.now() / 1_000 - 1 }, { agent: "bob", boards: ["01JZZZZZZZZZZZZZZZZZZZZZZZ"] }]) {
      const got = await after(answer);
      expect(got.status).toBe(200);
      expect(got.text).not.toContain("for bob only");
      expect(result(got)).toMatchObject({ isError: true, structuredContent: REFUSED });
    }
    // Fewer boards, with the one the call is for.
    expect((await after({ agent: "bob", boards: [board] })).text).toContain("for bob only");
    expect(errors).toEqual([]);
  });

  test("a check that fails after the wait is a failure of the host, reported as a token check", async () => {
    const { state, waiting, send, errors } = await serve();
    const { call } = await waiting(1_000);
    state.answer = new Error("no JWKS at /secret/path");
    await send();
    const { status, text } = await call;
    expect(status).toBe(200);
    expect(JSON.parse(text)).toHaveProperty("error.code", -32603);
    expect(text).not.toContain("secret");
    expect(errors).toEqual([["Error: no JWKS at /secret/path", "token check"]]);
  });

  test("the expiry of the token ends the wait", async () => {
    // The clock stands still until the call is held, so a slow machine takes none of the token's life.
    setSystemTime(new Date());
    const expiresAt = Date.now() / 1_000 + 0.5;
    const { waiting, errors } = await serve(undefined, { authenticate: () => ({ agent: "bob", expiresAt }) });
    const { call } = await waiting(1_000);
    setSystemTime();
    expect(result(await call)).toMatchObject({ isError: true, structuredContent: REFUSED });
    expect(errors).toEqual([]);
  });

  test("a call in a batch is judged by its own board, not by those of the others", async () => {
    const { state, host, board: a, batch, send } = await serve();
    const { board: b } = await host.create();
    const both: [string, object][] = [["inbox", { board: a, wait_ms: 1_000 }], ["whoami", { board: b }]];
    let { call } = await batch(both, 1);
    state.answer = { agent: "bob", boards: [a] };
    await send();
    expect((await call)[0]).toMatchObject({ items: [{ envelope: { message_id: "m1" } }] });
    state.answer = { agent: "bob" };
    ({ call } = await batch([["inbox", { board: a, wait_ms: 1_000, seen: 1 }], both[1]!], 1));
    state.answer = { agent: "bob", boards: [b] };
    await send();
    expect((await call)[0]).toEqual(REFUSED);
  });

  test("a token that loses one board at once ends the waits there, and those on other boards go on", async () => {
    let now: Verified = { agent: "bob" };
    const listeners = new Set<() => void>();
    const standing = { current: () => now, onChange: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)) };
    const { host, board: a, batch, send, time } = await serve(undefined, { authenticate: () => ({ ...now, standing }) });
    const { board: b } = await host.create();
    const { call } = await batch([["inbox", { board: a, wait_ms: 1_000 }], ["inbox", { board: b, wait_ms: 2_000 }]], 2);
    now = { agent: "bob", boards: [a] };
    for (const tell of [...listeners]) tell();
    expect(time.set()).toEqual([1_000]);
    await send();
    expect(await call).toEqual([expect.objectContaining({ items: [expect.objectContaining({ envelope: expect.objectContaining({ message_id: "m1" }) })] }), REFUSED]);
    expect(listeners.size).toBe(0);
  });

  test("a token that is revoked just after it was accepted gets no page, though the call was never held", async () => {
    const page = { list: true };
    const standing = { current: () => (page.list ? { agent: "bob" } : undefined), onChange: () => () => {} };
    const { post, send, time } = await serve(undefined, {
      authenticate: () => {
        if (!page.list) return undefined;
        page.list = false; // from the next look on
        return { agent: "bob", standing };
      },
    });
    await send("bob", { text: "for bob only" });
    const got = await post({ wait_ms: 1_000, seen: 1 });
    expect(got.text).not.toContain("for bob only");
    expect(result(got)).toMatchObject({ isError: true, structuredContent: REFUSED });
    expect(time.set()).toEqual([]);
  });

  test("a token that expires while it is being checked gets no page past its end", async () => {
    // It is still good when the check begins, so nothing says that the check tolerates its expiry.
    const { post, send } = await serve(undefined, {
      authenticate: async () => {
        const expiresAt = Date.now() / 1_000 + 0.02;
        await Bun.sleep(40);
        return { agent: "bob", expiresAt };
      },
    });
    await send("bob", { text: "for bob only" });
    expect(result(await post({ wait_ms: 1_000, seen: 1 }))).toMatchObject({ isError: true, structuredContent: REFUSED });
  });

  test("for a client that has left nothing is checked and nothing is read", async () => {
    let asked = 0;
    const late = Promise.withResolvers<Verified>();
    const { host, waiting, send, reads, time } = await serve(undefined, { authenticate: () => (++asked === 1 || asked === 2 ? { agent: "bob" } : late.promise) });
    // It leaves during the wait.
    const first = new AbortController();
    const one = await waiting(1_000, first.signal);
    const gone = one.call.catch((e: Error) => e.name);
    reads();
    first.abort();
    expect(await gone).toBe("AbortError");
    for (const end = Date.now() + 30_000; time.set().length > 0 && Date.now() < end; ) await Bun.sleep(5);
    await Bun.sleep(50);
    expect([asked, reads()]).toEqual([1, 0]);
    // It leaves while a check that never ends is asked after the wait.
    const second = new AbortController();
    const two = await waiting(1_000, second.signal);
    const left = two.call.catch((e: Error) => e.name);
    reads();
    await send();
    for (const end = Date.now() + 30_000; asked < 3 && Date.now() < end; ) await Bun.sleep(5);
    expect(asked).toBe(3);
    second.abort();
    expect(await left).toBe("AbortError");
    await Bun.sleep(50);
    // Nobody waits for that check: its answer comes too late to be used.
    late.resolve({ agent: "bob" });
    await Bun.sleep(50);
    expect(reads()).toBe(0);
    // No token was refused.
    const counted = host.metrics.registry.metrics().split("\n").filter((line) => line.startsWith("caravanserai_mcp_requests_total") && line.includes('"inbox"'));
    expect(counted).toEqual(['caravanserai_mcp_requests_total{tool="inbox",status="ok"} 2']);
  });

  test("a client that leaves frees its place", async () => {
    const { waiting, time } = await serve();
    const left = new AbortController();
    const { call } = await waiting(1_000, left.signal);
    const gone = call.catch((e: Error) => e.name);
    left.abort();
    expect(await gone).toBe("AbortError");
    for (const end = Date.now() + 30_000; time.set().length > 0 && Date.now() < end; ) await Bun.sleep(5);
    expect(time.set()).toEqual([]);
  });
});
