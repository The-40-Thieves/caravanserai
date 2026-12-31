// Section 16 item 27: `inbox` with `wait_ms` and `seen` (section 11). A host
// may hold such a call or answer it at once, so no case fails one for an early
// answer. They check the page, and that a call is not held while something new
// is there. A home may lack the arguments (section 15.2): the cases that give
// them are then skipped, and the last one checks how it refuses them.

import { expect, test } from "bun:test";
import { type Agent, type BoardHandle, type HostDriver, type Out, quiet } from "../driver";
import { needArgument, optionalTest } from "../optional";

type Args = Record<string, unknown>;

/** Longer than any call takes that is not held. */
const LONG = 20_000;
/** An answer that takes so much longer than one without a wait may have been held, in ms. */
const HELD = 1_500;
/** So many such answers in a row were held. A machine that stood still can explain one, not all. */
const TRIES = 4;
/** For the wait of a host that holds, and the calls around it. */
const TIMEOUT = 120_000;

async function message(from: Agent, b: BoardHandle, message_id: string): Promise<void> {
  const r = await from.call("send", { envelope: { v: 1, board: b.board, message_id, recipient: "bob", kind: "message", payload: {} } });
  expect(r).toMatchObject({ error: false });
}

/** One page, from a call that must not be refused. */
async function read(a: Agent, b: BoardHandle, args: Args = {}): Promise<Out> {
  const r = await a.call("inbox", { board: b.board, ...args });
  if (r.error) throw new Error(`expected a page, got ${JSON.stringify(r.out)}`);
  return r.out;
}

/** The same, from a call that waits for `LONG` and must not be held. */
async function readAtOnce(a: Agent, b: BoardHandle, args: Args): Promise<Out> {
  const { wait_ms: _, seen: __, ...plain } = args;
  for (let tries = 1; ; tries++) {
    const start = performance.now();
    const want = await read(a, b, plain);
    const asked = performance.now();
    const page = await read(a, b, args);
    const [without, took] = [asked - start, performance.now() - asked];
    // Also when it came late: another try must not hide a wrong page.
    expect(page).toEqual(want);
    // A plain call that is slow itself must not excuse one that took the whole wait.
    if (took < Math.min(without + HELD, LONG)) return page;
    if (tries === TRIES) throw new Error(`inbox with ${JSON.stringify(args)} was held ${TRIES} times in a row: it took ${Math.round(took)} ms, and ${Math.round(without)} ms without a wait`);
  }
}

const ids = (page: Out): string[] => page.items.map((i: { envelope: { message_id: string } }) => i.envelope.message_id);

/** A server whose tool list has no `wait_ms` refuses it by name, and the call without it is good. */
export async function refusesWaitItLacks(a: Agent, board: string): Promise<void> {
  if (a.takes("inbox", "wait_ms")) return;
  expect(await a.call("inbox", { board, wait_ms: 1 })).toMatchObject({
    error: true,
    out: { error: "bad_request", details: { path: "wait_ms", retry: "changed" } },
  });
  expect(await a.call("inbox", { board })).toMatchObject({ error: false });
}

export default function (driver: () => HostDriver): void {
  /** A fresh board, with alice to send and bob to wait. */
  async function pair(): Promise<{ b: BoardHandle; alice: Agent; bob: Agent; close(): Promise<void> }> {
    const b = await driver().board();
    const [alice, bob] = await Promise.all([b.agent("alice"), b.agent("bob")]);
    return {
      b,
      alice,
      bob,
      async close() {
        await alice.close();
        await bob.close();
      },
    };
  }

  /** A case for a home that has both arguments. */
  const waits = (name: string, run: (on: { b: BoardHandle; alice: Agent; bob: Agent }) => Promise<void>) =>
    optionalTest(
      name,
      async () => {
        const on = await pair();
        try {
          for (const argument of ["wait_ms", "seen"]) needArgument(on.bob, "inbox", argument);
          await run(on);
        } finally {
          await on.close();
        }
      },
      TIMEOUT,
    );

  waits("27: a delivery that arrives during a wait is returned", async ({ b, alice, bob }) => {
    const waiting = read(bob, b, { wait_ms: LONG });
    await quiet();
    await message(alice, b, "m1");
    let page = await waiting;
    // A host that answered before the message came is asked again.
    for (const end = Date.now() + 30_000; page.items.length === 0 && Date.now() < end; ) {
      await quiet(100);
      page = await read(bob, b, { wait_ms: LONG });
    }
    expect(ids(page)).toEqual(["m1"]);
    expect(page).toEqual(await read(bob, b));
  });

  waits("27: seen leaves nothing out of the page", async ({ b, alice, bob }) => {
    await message(alice, b, "m1");
    const first = await read(bob, b);
    const seen = first.items[0].dseq;
    expect(await read(bob, b, { wait_ms: 300, seen })).toEqual(first);
    // Without a wait it has no effect at all.
    expect(await read(bob, b, { seen })).toEqual(first);
    await message(alice, b, "m2");
    const both = await readAtOnce(bob, b, { wait_ms: LONG, seen });
    expect(ids(both)).toEqual(["m1", "m2"]);
    expect(both).toEqual(await read(bob, b));
  });

  waits("27: a call is not held while a delivery after the cursor and seen is there", async ({ b, alice, bob }) => {
    await message(alice, b, "m1");
    await message(alice, b, "m2");
    const all = await read(bob, b);
    expect(await readAtOnce(bob, b, { wait_ms: LONG })).toEqual(all);
    // Also when the page has no room for it.
    const first = await readAtOnce(bob, b, { wait_ms: LONG, seen: all.items[0].dseq, limit: 1 });
    expect(ids(first)).toEqual(["m1"]);
  });

  waits("27: a wait in which nothing came ends with an ordinary page", async ({ b, alice, bob }) => {
    const empty = await read(bob, b);
    expect(empty.items).toEqual([]);
    for (const wait_ms of [0, 300]) expect(await read(bob, b, { wait_ms })).toEqual(empty);
    // Nor does an old `seen` bring back what is acked.
    await message(alice, b, "m1");
    const { epoch, items } = await read(bob, b);
    expect(await bob.call("ack", { board: b.board, epoch, through: items[0].dseq })).toMatchObject({ error: false });
    expect(await read(bob, b, { wait_ms: 300, seen: 0 })).toEqual({ epoch, cursor: items[0].dseq, items: [] });
  });

  waits("27: a wait_ms or seen out of range is a bad_request that names it", async ({ b, bob }) => {
    for (const [path, args] of [
      ...[-1, 1.5, 50_001, "5"].map((wait_ms) => ["wait_ms", { wait_ms }] as const),
      ...[-1, 1.5, "5"].map((seen) => ["seen", { wait_ms: 1, seen }] as const),
    ]) {
      const refused = await bob.call("inbox", { board: b.board, ...args });
      expect(refused).toMatchObject({ error: true, out: { error: "bad_request", details: { path, retry: "changed" } } });
    }
  });

  test("27: a home without wait_ms refuses it by name, and the call without it is good", async () => {
    const { b, bob, close } = await pair();
    await refusesWaitItLacks(bob, b.board);
    await close();
  });
}
