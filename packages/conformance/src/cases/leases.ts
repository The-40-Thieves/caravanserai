// Section 16 item 12: lease expiry. Expire-first on the next write that names
// a card (section 6.2, section 7 step 3), the exact `card.expire` bytes
// (section 6.6), passed leases counted as released by `ready` (sections 6.3
// and 11), heartbeats extending a lease, terminal cards never expiring, and
// each host expiring passed leases on its own. Board time is moved with the
// `offset_ms` knob; the on-its-own cases wait real time on a 1000 ms lease,
// the shortest `lease_ms` allows.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { type Agent, type BoardHandle, type Dump, eventually, type HostDriver, quiet } from "../driver";

const LEASE = 60_000;
/** An offset past a LEASE claimed at offset 0 (at or after the expiry counts as passed). */
const PAST = LEASE + 1_000;

/** `sha(x)` of section 2: lower-case hex SHA-256 of the UTF-8 bytes. */
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const expireId = (card: string, epoch: number) => `board.expire.${sha(card)}.${epoch}`;

// biome-ignore lint/suspicious/noExplicitAny: parsed store rows are checked field by field.
type Row = { receipt: any; envelope: any; raw: string };

function rows(d: Dump): Row[] {
  return d.receipts.map((r, i) => ({ receipt: JSON.parse(r), envelope: JSON.parse(d.envelopes[i]!), raw: d.envelopes[i]! }));
}

const expiries = (rs: Row[], card?: string) =>
  rs.filter((r) => r.envelope.kind === "card.expire" && (card === undefined || r.envelope.card?.id === card));

async function create(b: BoardHandle, owner: Agent, id: string): Promise<void> {
  const r = await owner.call("send", {
    envelope: { v: 1, board: b.board, message_id: `create-${id}`, recipient: "@board", kind: "card.create", card: { id }, payload: { title: id } },
  });
  expect(r).toMatchObject({ error: false, out: { card: { id, generation: 1, lease_epoch: 0 } } });
}

async function claim(b: BoardHandle, who: Agent, id: string, generation: number, lease_ms: number, mid = `claim-${id}-${generation}`) {
  const r = await who.call("claim", { board: b.board, message_id: mid, card_id: id, generation, lease_ms });
  expect(r.error).toBe(false);
  return r.out;
}

async function readyIds(b: BoardHandle, who: Agent): Promise<string[]> {
  const r = await who.call("ready", { board: b.board });
  expect(r.error).toBe(false);
  return r.out.cards.map((c: { id: string }) => c.id);
}

export default function (driver: () => HostDriver): void {
  test("12: a holder whose lease passed gets not_holder, and the card.expire it triggered is stored with the section 6.6 bytes", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    await create(b, alice, "T");
    await claim(b, bob, "T", 1, LEASE);
    const before = (await b.dump()).receipts.length;

    await b.knobs({ offset_ms: PAST });
    expect(await bob.call("heartbeat", { board: b.board, message_id: "hb-T", card_id: "T", lease_epoch: 1 })).toMatchObject({
      error: true,
      out: { error: "not_holder" },
    });

    // The refused heartbeat stored nothing; the expiry it triggered committed.
    const after = rows(await b.dump());
    expect(after.length).toBe(before + 1);
    const exp = after[before]!;
    expect(exp.receipt).toMatchObject({
      seq: before + 1,
      sender: "@board",
      message_id: expireId("T", 1),
      card: { id: "T", generation: 3, lease_epoch: 1 },
    });
    // Canonical bytes: members sorted, sender and recipient both @board.
    const want = JSON.stringify({
      board: b.board,
      card: { id: "T" },
      kind: "card.expire",
      message_id: expireId("T", 1),
      payload: { lease_epoch: 1 },
      recipient: "@board",
      sender: "@board",
      v: 1,
    });
    expect(exp.raw).toBe(want);
    await alice.close();
    await bob.close();
  });

  test("12: expire-first commits card.expire directly before the write that names the card, then anyone can claim it", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const carol = await b.agent("carol");
    await create(b, alice, "T");
    await claim(b, bob, "T", 1, LEASE);
    const before = (await b.dump()).receipts.length;

    await b.knobs({ offset_ms: PAST });
    // Generation 3: the claim moved it to 2, the expiry moves it to 3.
    const claimed = await claim(b, carol, "T", 3, LEASE);
    expect(claimed.card).toEqual({ id: "T", generation: 4, lease_epoch: 2 });

    const after = rows(await b.dump());
    const exp = expiries(after, "T");
    expect(exp.length).toBe(1);
    expect(exp[0]!.receipt.seq).toBe(before + 1);
    expect(exp[0]!.receipt.card).toEqual({ id: "T", generation: 3, lease_epoch: 1 });
    // The claim's receipt follows the expiry's with no other commit between.
    expect(claimed.seq).toBe(before + 2);
    expect(after[before + 1]!.receipt).toEqual(claimed);

    // The old holder, and the owner, got the expiry delivered.
    for (const who of [bob, alice]) {
      const inbox = await who.call("inbox", { board: b.board, limit: 200 });
      expect(inbox.error).toBe(false);
      const kinds = inbox.out.items.map((i: { envelope: { kind: string; card?: { id: string } } }) => `${i.envelope.kind} ${i.envelope.card?.id}`);
      expect(kinds).toContain("card.expire T");
    }
    // bob's old epoch is now stale for good.
    expect(await bob.call("heartbeat", { board: b.board, message_id: "hb-old", card_id: "T", lease_epoch: 1 })).toMatchObject({
      error: true,
      out: { error: "not_holder" },
    });
    await alice.close();
    await bob.close();
    await carol.close();
  });

  test("12: an expiry commit does not trigger expire-first: only the named card is expired before the write", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const carol = await b.agent("carol");
    await create(b, alice, "A");
    await create(b, alice, "B");
    await claim(b, bob, "A", 1, LEASE);
    await claim(b, bob, "B", 1, LEASE);
    const before = (await b.dump()).receipts.length;

    await b.knobs({ offset_ms: PAST });
    const claimed = await claim(b, carol, "A", 3, LEASE);
    expect(claimed.seq).toBe(before + 2);

    const after = rows(await b.dump());
    // A's expiry, then A's claim, with nothing between them. B's lease has
    // passed too, but no write named B before the claim, so if the host
    // expires B on its own that commit comes later.
    expect(after[before]!.receipt).toMatchObject({ message_id: expireId("A", 1), card: { id: "A", generation: 3, lease_epoch: 1 } });
    expect(after[before + 1]!.receipt).toEqual(claimed);
    expect(expiries(after, "A").length).toBe(1);
    expect(expiries(after, "B").length).toBeLessThanOrEqual(1);
    // Every expiry is for a lease that had passed: no expiry of an expiry.
    for (const e of expiries(after)) expect(e.envelope.payload).toEqual({ lease_epoch: 1 });
    await alice.close();
    await bob.close();
    await carol.close();
  });

  test("12: ready counts a passed lease as released, and a claim with the listed generation succeeds", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const carol = await b.agent("carol");
    await create(b, alice, "T");
    await claim(b, bob, "T", 1, LEASE);
    expect(await readyIds(b, carol)).not.toContain("T");

    await b.knobs({ offset_ms: PAST });
    // get_card shows the passed lease as released. It reads first, so that the
    // host has had no call yet that would expire it. That reading commits no
    // expiry is checked in crates/core/tests/cards.rs.
    const seen = (await carol.call("get_card", { board: b.board, card_id: "T" })).out;
    expect(seen).toEqual({ id: "T", state: "submitted", generation: expect.any(Number), lease_epoch: 1, owner: "alice", title: "T", prerequisites: [] });
    const ready = await carol.call("ready", { board: b.board });
    expect(ready.error).toBe(false);
    const listed = ready.out.cards.find((c: { id: string }) => c.id === "T");
    expect(listed).toMatchObject({ id: "T", title: "T", owner: "alice" });
    expect(listed.generation).toBe(seen.generation);
    for (const who of [alice, bob]) expect((await who.call("get_card", { board: b.board, card_id: "T" })).out).toEqual(seen);
    const claimed = await claim(b, carol, "T", listed.generation, LEASE);
    expect(claimed.card).toMatchObject({ id: "T", lease_epoch: 2 });
    const expired = expiries(rows(await b.dump()), "T");
    expect(expired.length).toBe(1);
    // ready listed the generation the card has once its passed lease is
    // expired, so a claim with it is not stale.
    expect(listed.generation).toBe(expired[0]!.receipt.card.generation);
    await alice.close();
    await bob.close();
    await carol.close();
  });

  test("12: a passed lease on an input-required (input) card expires to submitted and is ready again", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const carol = await b.agent("carol");
    await create(b, alice, "T");
    await claim(b, bob, "T", 1, LEASE);
    const waiting = await bob.call("transition", {
      board: b.board,
      message_id: "wait-T",
      card_id: "T",
      generation: 2,
      lease_epoch: 1,
      to: "input-required",
      awaiting: "input",
    });
    expect(waiting).toMatchObject({ error: false, out: { card: { id: "T", generation: 3, lease_epoch: 1 } } });
    expect(await readyIds(b, carol)).not.toContain("T");

    await b.knobs({ offset_ms: PAST });
    // Expiry: generation 4, state submitted, awaiting cleared, so claimable.
    const claimed = await claim(b, carol, "T", 4, LEASE);
    expect(claimed.card).toEqual({ id: "T", generation: 5, lease_epoch: 2 });
    expect(expiries(rows(await b.dump()), "T").map((e) => e.receipt.card)).toEqual([{ id: "T", generation: 4, lease_epoch: 1 }]);
    await alice.close();
    await bob.close();
    await carol.close();
  });

  test("12: a heartbeat before the deadline keeps the holder after the old deadline passes", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const carol = await b.agent("carol");
    await create(b, alice, "T");
    await claim(b, bob, "T", 1, LEASE);

    // Halfway through, bob extends the lease to half + LEASE.
    await b.knobs({ offset_ms: LEASE / 2 });
    const hb = await bob.call("heartbeat", { board: b.board, message_id: "hb-1", card_id: "T", lease_epoch: 1, lease_ms: LEASE });
    expect(hb).toMatchObject({ error: false, out: { card: { id: "T", generation: 2, lease_epoch: 1 } } });

    // The old deadline has passed, the new one has not.
    await b.knobs({ offset_ms: PAST });
    expect(await readyIds(b, carol)).not.toContain("T");
    expect(await carol.call("claim", { board: b.board, message_id: "steal", card_id: "T", generation: 2 })).toMatchObject({
      error: true,
      out: { error: "not_ready" },
    });
    expect(await bob.call("heartbeat", { board: b.board, message_id: "hb-2", card_id: "T", lease_epoch: 1 })).toMatchObject({
      error: false,
      out: { card: { id: "T", generation: 2, lease_epoch: 1 } },
    });
    expect(expiries(rows(await b.dump()), "T")).toEqual([]);

    // hb-2 renewed with the default lease (300000 ms) at offset PAST: past that, bob loses it.
    await b.knobs({ offset_ms: PAST + 300_000 });
    expect(await bob.call("heartbeat", { board: b.board, message_id: "hb-3", card_id: "T", lease_epoch: 1 })).toMatchObject({
      error: true,
      out: { error: "not_holder" },
    });
    expect(expiries(rows(await b.dump()), "T").length).toBe(1);
    await alice.close();
    await bob.close();
    await carol.close();
  });

  test("12: a card that reaches a terminal state never gets a card.expire, even after its old lease time passes", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    for (const id of ["DONE", "FAIL", "CANCEL"]) {
      await create(b, alice, id);
      await claim(b, bob, id, 1, LEASE);
    }
    const t = (who: Agent, id: string, to: string, lease_epoch?: number) =>
      who.call("transition", { board: b.board, message_id: `to-${id}`, card_id: id, generation: 2, ...(lease_epoch ? { lease_epoch } : {}), to });
    expect((await t(bob, "DONE", "completed", 1)).error).toBe(false);
    expect((await t(bob, "FAIL", "failed", 1)).error).toBe(false);
    // The owner cancels while bob still holds the lease.
    expect((await t(alice, "CANCEL", "canceled")).error).toBe(false);

    // Long past every old deadline: writes naming the cards, and writes and
    // reads elsewhere that let a host sweep, still expire nothing.
    await b.knobs({ offset_ms: 3_600_000 });
    for (const id of ["DONE", "FAIL", "CANCEL"]) {
      expect(await bob.call("heartbeat", { board: b.board, message_id: `hb-${id}`, card_id: id, lease_epoch: 1 })).toMatchObject({
        error: true,
        out: { error: "illegal_transition" },
      });
    }
    await create(b, alice, "OTHER");
    expect(await readyIds(b, bob)).toEqual(["OTHER"]);
    await quiet();
    expect(expiries(rows(await b.dump()))).toEqual([]);
    await alice.close();
    await bob.close();
  });

  test("12: a lease released and reclaimed before its deadline writes no expiry when that deadline passes", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const carol = await b.agent("carol");
    // A real lease, released at once; carol then holds epoch 2 for LEASE. Only
    // when it passed before the answer came, a new card gets a longer one.
    let card = "";
    for (const lease of [1_000, 5_000, 20_000]) {
      card = `T${lease}`;
      await create(b, alice, card);
      const start = performance.now();
      await claim(b, bob, card, 1, lease);
      const released = await bob.call("transition", { board: b.board, message_id: `rel-${card}`, card_id: card, generation: 2, lease_epoch: 1, to: "submitted" });
      const late = performance.now() - start >= lease;
      // Section 6.2: the board expires the lease first, and then refuses its
      // old holder with one of these. Any other refusal is wrong.
      if (released.error && late && lease < 20_000 && ["not_holder", "role_denied"].includes(released.out.error) && expiries(rows(await b.dump()), card).length === 1) continue;
      expect(released).toMatchObject({ error: false, out: { card: { id: card, generation: 3, lease_epoch: 1 } } });
      await claim(b, carol, card, 3, LEASE);
      // Wait past epoch 1's deadline on the real clock, with timers free to fire.
      await quiet(lease + 1_500);
      break;
    }
    expect(await carol.call("heartbeat", { board: b.board, message_id: "hb-T", card_id: card, lease_epoch: 2 })).toMatchObject({
      error: false,
      out: { card: { id: card, generation: 4, lease_epoch: 2 } },
    });
    expect(expiries(rows(await b.dump()), card)).toEqual([]);
    await alice.close();
    await bob.close();
    await carol.close();
  }, 120_000);

  test("12: a host expires a passed lease on its own, once, and wakes the holder", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const wake = await b.wake("bob");
    await create(b, alice, "T");
    await claim(b, bob, "T", 1, 1_000);

    // No request drives the board now: only the host's own timer can expire it.
    const exp = await eventually(async () => {
      const e = expiries(rows(await b.dump()), "T");
      expect(e.length).toBe(1);
      return e[0]!;
    });
    expect(exp.receipt).toMatchObject({ sender: "@board", message_id: expireId("T", 1), card: { id: "T", generation: 3, lease_epoch: 1 } });
    await eventually(() => expect(wake.events.some((e) => e.kind === "card.expire" && e.card === "T" && e.seq === exp.receipt.seq)).toBe(true));
    const inbox = await bob.call("inbox", { board: b.board });
    expect(inbox.out.items.some((i: { envelope: { kind: string } }) => i.envelope.kind === "card.expire")).toBe(true);

    // More time, a read and writes after the expiry: a timer that fires again,
    // or a sweep that sees the same lease, adds no second expiry.
    await quiet(1_500);
    expect(await readyIds(b, bob)).toContain("T");
    await create(b, alice, "OTHER");
    const after = rows(await b.dump());
    expect(expiries(after).length).toBe(1);
    const ids = after.map((r) => `${r.receipt.sender} ${r.receipt.message_id}`);
    expect(new Set(ids).size).toBe(ids.length);
    wake.close();
    await alice.close();
    await bob.close();
  }, 120_000);
}
