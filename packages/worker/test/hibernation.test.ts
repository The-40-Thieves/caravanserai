// A board object that has left memory: the end of its wake streams, and the
// policy it wakes on. In a file of its own, with its own `wrangler dev`: it
// waits for the object to go idle, and Bun kills every child process when a
// test runs out of time.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { configHome, doc, edge, P1, P2, VERSIONS } from "./config-home";
import { freePort, rawPartyline, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("a hibernated board object in workerd", () => {
  let wrangler: Awaited<ReturnType<typeof startWrangler>>;
  let host: string;

  beforeAll(async () => {
    const port = await freePort();
    wrangler = await startWrangler(port);
    host = `127.0.0.1:${port}`;
  }, 150_000);

  afterAll(() => {
    wrangler?.child.kill();
  });

  test("the token's expiry outlasts hibernation, and a client cannot name one", async () => {
    const created = await fetch(`http://${host}/test/boards`, { method: "POST" });
    expect(created.status).toBe(200);
    const { board } = (await created.json()) as { board: string };
    const instance = async () => ((await (await fetch(`http://${host}/test/boards/${board}/storage`)).json()) as { instance: string }).instance;
    const before = await instance();
    const url = (agent: string, token: string) => `ws://${host}/boards/${board}/partyline/wake/${agent}?v=1&token=${token}`;
    const headers = { "x-caravanserai-expires": "1" };
    const forged = new WebSocket(url("alice", "tok-alice"), { headers } as unknown as string[]);
    let closed = 0;
    forged.onclose = (e) => (closed = e.code);
    // Long enough for the idle object to leave memory (10 seconds), on a slow machine too.
    const stream = rawPartyline(url("bob", `tok-bob~${Math.ceil(Date.now() / 1_000) + 25}`));
    await stream.opened;
    expect(await stream.closed).toMatchObject({ code: 4401 });
    stream.end();
    expect(closed).toBe(0);
    expect(await instance()).not.toBe(before);
    forged.close(1000);
  }, 120_000);

  // Home /h reads its token list and its policies from a store. Each hook of
  // the fixture wakes the object, and so does each request: a test asks for
  // the instance before the sleep and after what it looks at, never between.
  const sleepy = () => configHome(new URL(`http://${host}/`), "/h");
  /** Longer than an idle object stays in memory (10 seconds), on a slow machine too. */
  const IDLE_MS = 15_000;
  const SENT = { sender: "alice", sig: expect.any(String) };

  test("the stream of a token that was removed while the object slept ends, with nothing to drive it", async () => {
    const home = sleepy();
    await home.tokens("alice", "bob");
    const { board } = await home.create(P1);
    const { instance } = await home.storage(board);
    // A second board, whose store goes on answering.
    const { board: plain } = await home.create(P1);
    const start = Date.now();
    const [stream, beside] = [rawPartyline(home.wakeUrl(board, "bob")), rawPartyline(home.wakeUrl(plain, "bob"))];
    const opened = await Promise.all([stream, beside].map((s) => s.opened.then(() => Date.now())));
    await Bun.sleep(IDLE_MS);
    await home.tokens("alice");
    // The object reads its policy when it wakes to close the stream: that must not hold the close up.
    await home.policy(board, "!hang");
    const [closed, other] = await Promise.all([stream.closed, beside.closed]);
    expect(closed).toMatchObject({ code: 1012, reason: "connect again" });
    expect(closed.at - start).toBeGreaterThanOrEqual(24_990);
    // The read is given up after 5 seconds: a close that waited for it would come that much later than the other one.
    expect(closed.at - opened[0]! - (other.at - opened[1]!)).toBeLessThan(4_000);
    stream.end();
    beside.end();
    expect((await home.storage(board)).instance).not.toBe(instance);
    const again = rawPartyline(home.wakeUrl(board, "bob"));
    expect(await again.closed).toMatchObject({ code: 4401, reason: "token refused" });
    again.end();
  }, 120_000);

  test("a board wakes on the document in the store, or on the last good one it read", async () => {
    const home = sleepy();
    await home.tokens("alice", "bob");
    const P1_CARDS = doc([edge("alice", "bob"), edge("alice", "@board", "card.create"), edge("bob", "@board", "card.claim"), edge("alice", "bob", "card.notify")]);
    /** A board that is open on `first`, and then has read `then`. */
    const open = async (first: string, then?: string) => {
      const { board } = await home.create(first);
      if (then !== undefined) {
        await home.policy(board, then);
        await Bun.sleep(1_100);
        expect((await home.send(board, "before")).error).toBe(then === P2 ? "no_edge" : undefined);
      }
      return { board, ...(await home.storage(board)) };
    };
    const [changed, badAfterP2, downAfterP1, unread, other, hung, none, hungNone, otherToo, hungToo, lease] = await Promise.all([
      open(P1),
      open(P1, P2),
      open(P2, P1),
      open(P1),
      open(P1),
      open(P1),
      open(P1),
      open(P1),
      open(P1),
      open(P1),
      open(P1_CARDS),
    ]);

    // One board has a lease that ends while the object sleeps, and a stream to see it on.
    const card = { v: 1, board: lease.board, message_id: "create-L", recipient: "@board", kind: "card.create", card: { id: "L" }, payload: { title: "L" } };
    const watch = rawPartyline(home.wakeUrl(lease.board, "alice"));
    await watch.opened;
    expect(await home.call(lease.board, "tok-alice", "send", { envelope: card })).toMatchObject(SENT);
    const claim = await home.call(lease.board, "tok-bob", "claim", { board: lease.board, message_id: "claim-L", card_id: "L", generation: 1, lease_ms: 20_000 });
    expect(claim).toMatchObject({ card: { id: "L" } });
    // Now, not after the sleep: on a slow machine the lease may be over by then.
    await home.policy(lease.board, "!throw");
    const expired = () => watch.frames.some((f) => f.t === "event" && f.event.kind === "card.expire" && f.event.card === "L");
    // Two boards have read no document that they could keep.
    await home.row(none.board, "policy", null);
    await home.row(hungNone.board, "policy", null);
    const { reads } = await home.boardErrors(hungNone.board);

    await Bun.sleep(IDLE_MS);
    await home.policy(none.board, '{"edges": "a secret plan"}');
    await home.policy(changed.board, P2);
    await home.policy(badAfterP2.board, "not json");
    await home.policy(downAfterP1.board, "!throw");
    // This board never reads the P2: it follows the last good document that it read itself.
    await home.policy(unread.board, P2);
    await home.policy(unread.board, "not json");
    await home.policy(hung.board, "!hang");
    await home.policy(hungNone.board, "!hang");
    await home.policy(hungToo.board, "!hang");

    const sent = async (b: { board: string; instance: string }) => {
      const answer = await home.send(b.board, "after");
      const { errors } = await home.boardErrors(b.board);
      expect((await home.storage(b.board)).instance).not.toBe(b.instance);
      return { answer, errors };
    };
    const inbox = async (b: string) => (await home.post(b, "mcp", "tok-alice", "tools/call", { name: "inbox", arguments: { board: b } })).text();
    const start = Date.now();
    const hanging = Promise.all([sent(hung).then((r) => ({ ...r, at: Date.now() })), inbox(hungNone.board)]);
    const woken = await Promise.all([changed, badAfterP2, downAfterP1, unread, other].map(sent));
    const others = Date.now();
    const NO_EDGE = { error: "no_edge" };
    expect(woken).toMatchObject([
      { answer: NO_EDGE, errors: [] },
      { answer: NO_EDGE, errors: [{ during: "policy refresh" }] },
      { answer: SENT, errors: [{ during: "policy refresh", message: "the store is down" }] },
      { answer: SENT, errors: [{ during: "policy refresh" }] },
      { answer: SENT, errors: [] },
    ]);
    // The call that wakes a board waits for one read, not for one at the
    // wake and one of its own: also when a read is old after a second, as
    // here, and with no policy in force.
    const [late, unopened] = await hanging;
    expect(late.at - start).toBeGreaterThanOrEqual(4_900);
    // A store that hangs holds up its own board alone. A test that stood still
    // sees all the answers at once: then two boards that still sleep tell.
    let ahead = late.at - others;
    if (ahead < 1_000) {
      const held = sent(hungToo).then(() => Date.now());
      // Its read has begun when the other one asks.
      await Bun.sleep(500);
      const free = await sent(otherToo).then(() => Date.now());
      ahead = (await held) - free;
    }
    expect(ahead).toBeGreaterThanOrEqual(1_000);
    expect(late.answer).toMatchObject(SENT);
    const HUNG = "the policy source gave no document within 5 seconds";
    expect(late.errors).toEqual([{ during: "policy refresh", message: HUNG }]);
    expect(unopened).toContain("the board is unavailable");
    expect(await home.boardErrors(hungNone.board)).toEqual({ errors: [{ during: "policy load", message: HUNG }], reads: reads + 1 });
    // The next call asks again.
    await home.policy(hungNone.board, P1);
    expect(await home.send(hungNone.board, "after")).toMatchObject(SENT);

    // With no policy at all the board runs no call, and says no more than that.
    const refused = await inbox(none.board);
    expect(refused).toContain("the board is unavailable");
    expect(refused).not.toMatch(/secret|policy/);
    const unavailable = rawPartyline(home.wakeUrl(none.board, "alice"));
    expect(await unavailable.closed).toMatchObject({ code: 1011, reason: "board unavailable" });
    unavailable.end();
    expect(unavailable.frames).toEqual([]);
    const failed = (await home.boardErrors(none.board)).errors.map((e) => e.during);
    expect(new Set(failed)).toEqual(new Set(["policy load"]));
    expect((await home.storage(none.board)).instance).not.toBe(none.instance);
    // The next call tries the source again.
    await home.policy(none.board, P1);
    expect(await home.send(none.board, "after")).toMatchObject(SENT);

    // The lease job wakes its board by itself, and its policy from before lets it work.
    for (const end = Date.now() + 30_000; !expired() && Date.now() < end; ) await Bun.sleep(50);
    expect(expired()).toBe(true);
    const { errors } = await home.boardErrors(lease.board);
    expect(errors.length).toBeGreaterThan(0);
    expect(new Set(errors.map((e) => `${e.during}: ${e.message}`))).toEqual(new Set(["policy refresh: the store is down"]));
    expect((await home.storage(lease.board)).instance).not.toBe(lease.instance);
    watch.end();
  }, 120_000);

  test("whoami and list_cards answer from the document that a board wakes on, and a held inbox call from the board that woke", async () => {
    const home = sleepy();
    await home.tokens("alice", "bob", "carol");
    const claim = edge("bob", "@board", "card.claim");
    const create = edge("alice", "@board", "card.create");
    const [WITH, WITHOUT] = [doc([create, claim]), doc([create])];
    const make = async (first: string, then?: string) => {
      const { board } = await home.create(first);
      expect(await home.call(board, "tok-alice", "send", { envelope: { v: 1, board, message_id: "c", recipient: "@board", kind: "card.create", card: { id: "C" }, payload: { title: "C" } } })).toMatchObject(SENT);
      if (then !== undefined) {
        await home.policy(board, then);
        await Bun.sleep(1_100);
        await home.call(board, "tok-bob", "whoami", { board });
      }
      return { board, ...(await home.storage(board)) };
    };
    const [taken, bad, down, unread, none] = await Promise.all([make(WITH), make(WITH, WITHOUT), make(WITHOUT, WITH), make(WITH), make(WITH)]);
    await home.row(none.board, "policy", null);
    // One more board, on which calls wait through the sleep.
    const held = await make(doc([create, edge("alice", "bob"), edge("alice", "carol")]));
    const calls = VERSIONS.map((version) => home.inbox(held.board, "tok-bob", { wait_ms: 50_000 }, version));
    const revoked = home.inbox(held.board, "tok-carol", { wait_ms: 50_000 });
    await home.untilHeld(held.board, 3);
    await Bun.sleep(IDLE_MS);
    expect([...calls, revoked].map((c) => c.done())).toEqual([false, false, false]);
    await home.tokens("alice", "bob");
    await home.send(held.board, "late");
    await home.send(held.board, "carols", "carol");
    // Before their time is over: the woken object ends the waits.
    for (const { out, ms } of await Promise.all(calls.map((c) => c.answer))) {
      expect(out).toMatchObject({ items: [{ envelope: { message_id: "late" } }] });
      expect(ms).toBeLessThan(50_000);
    }
    const { out, text, ms } = await revoked.answer;
    expect(ms).toBeLessThan(50_000);
    expect(out).toMatchObject({ error: "unauthenticated" });
    expect(text).not.toContain("carols");
    expect((await home.storage(held.board)).instance).not.toBe(held.instance);
    await home.policy(taken.board, WITHOUT);
    await home.policy(bad.board, "not json");
    await home.policy(down.board, "!throw");
    // It never reads the document without the edge: it wakes on the last good one that it read.
    await home.policy(unread.board, WITHOUT);
    await home.policy(unread.board, "not json");
    await home.policy(none.board, "!throw");

    const seen = async ({ board, instance }: { board: string; instance: string }) => {
      // Both at once: either may be the call that wakes the board.
      const [who, page] = await Promise.all([home.call(board, "tok-bob", "whoami", { board }), home.call(board, "tok-bob", "list_cards", { board, role: "ready" })]);
      expect((await home.storage(board)).instance).not.toBe(instance);
      expect(who.complete).toBe(true);
      return [who.edges.map((e: { action: string }) => e.action), page.cards.map((c: { id: string }) => c.id)];
    };
    const [HAS, HAS_NOT] = [[["send:card.claim"], ["C"]], [[], []]];
    expect(await Promise.all([taken, bad, down, unread].map(seen))).toEqual([HAS_NOT, HAS_NOT, HAS, HAS]);
    // With no policy in force there is no answer, and not an empty one.
    for (const name of ["whoami", "list_cards"]) {
      const answer = await (await home.post(none.board, "mcp", "tok-bob", "tools/call", { name, arguments: { board: none.board } })).text();
      expect(answer).toContain("the board is unavailable");
      expect(answer).not.toMatch(/structuredContent|policy|store is down/);
    }
    expect((await home.storage(none.board)).instance).not.toBe(none.instance);
  }, 120_000);
});
