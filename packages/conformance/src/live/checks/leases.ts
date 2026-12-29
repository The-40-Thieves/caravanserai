// Item 12 of section 16: a lease that has passed is expired before the next
// write that names its card. These checks wait for real leases, the shortest
// there are. When one ends is what the server says, not this clock.

import type { Agent } from "../agent";
import type { CheckDef, Ctx, Item } from "../context";
import { Failed, NotChecked } from "../outcome";
import { claim, create, expiry, LEAST_MS, move, OVER_MS } from "./steps";

/** Whether a delivery is an expiry of one of this check's cards. */
const isExpiry = (c: Ctx) => ({ envelope }: Item) => envelope.kind === "card.expire" && envelope.card.id.startsWith(c.card(""));

/** The one `card.expire` of this check that has come to `agent`. */
async function expired(c: Ctx, agent: Agent): Promise<Item> {
  const found = (await c.drain(agent)).filter(isExpiry(c));
  if (found.length !== 1) throw new Failed(`wanted one card.expire in the inbox of the ${agent.role}, got ${found.length}`);
  return found[0]!;
}

export const leases = {
  "12.expires": {
    item: 12,
    title: "The holder of a passed lease is refused, and the board writes card.expire",
    spec: "6.2, 6.4, 6.6 and 9.1",
    async run(c) {
      const { L, W } = c;
      const card_id = await create(c, L, "a");
      const start = performance.now();
      const { committed_at } = await claim(c, W, "a", 1, LEAST_MS);
      const { holder, lease_expires_at: deadline } = c.ok(await c.call(L, "get_card", { card_id }));
      if (holder === undefined && performance.now() - start >= LEAST_MS) throw new NotChecked("not_reached", `the answers took too long for a lease of ${LEAST_MS} ms`);
      c.equal(holder, W.id, "the holder of the card after its claim");
      // The spec says "now", and not that this is the time of the commit.
      if (!(Math.abs(deadline - committed_at - LEAST_MS) <= 1_000)) throw new Failed(`a lease of ${LEAST_MS} ms from a claim at ${committed_at}: lease_expires_at is ${deadline}`);
      await c.sleep(OVER_MS);
      c.refused(await c.call(W, "heartbeat", { card_id, lease_epoch: 1 }), "not_holder");

      const want = await expiry(c.board, card_id, 1);
      for (const agent of [L, W]) {
        const { envelope, receipt } = await expired(c, agent);
        c.equal(envelope, want, "the card.expire");
        const { sender, message_id, card } = receipt;
        c.equal({ sender, message_id, card }, { sender: "@board", message_id: want.message_id, card: { id: card_id, generation: 3, lease_epoch: 1 } }, "the receipt of the card.expire");
        if (receipt.committed_at < deadline) throw new Failed(`card.expire at ${receipt.committed_at}, before the lease passed at ${deadline}`);
      }
    },
  },
  "12.before-write": {
    item: 12,
    title: "The expiry comes before the write that names the card",
    spec: "6.2 and 7 step 3",
    async run(c) {
      const { L, W, R } = c;
      const id = await create(c, L, "a");
      await claim(c, W, "a", 1, LEAST_MS);
      await c.sleep(OVER_MS);
      // The claim made it generation 2, and the expiry 3.
      const { seq, card } = await claim(c, R, "a", 3);
      c.equal(card, { id, generation: 4, lease_epoch: 2 }, "the card in the receipt of the new claim");
      const { receipt } = await expired(c, L);
      if (receipt.seq >= seq) throw new Failed(`card.expire with seq ${receipt.seq}, after the claim that names the card with seq ${seq}`);
    },
  },
  "12.waiting": {
    item: 12,
    title: "The lease of a card that waits for input passes too",
    spec: "6.5 and 6.6",
    async run(c) {
      const { L, W, R } = c;
      const id = await create(c, L, "a");
      const inTime = c.lease(LEAST_MS);
      const { card } = await claim(c, W, "a", 1, LEAST_MS);
      c.ok(inTime(await move(c, W, "a", card, "input-required", { awaiting: "input" })));
      await c.sleep(OVER_MS);
      const taken = await claim(c, R, "a", 4);
      c.equal(taken.card, { id, generation: 5, lease_epoch: 2 }, "the card in the receipt of the new claim");
    },
  },
  "12.terminal": {
    item: 12,
    title: "A card that is over has no lease that can pass",
    spec: "6.1 and 6.5",
    async run(c) {
      const { L, W } = c;
      const ends: [to: string, by: Agent][] = [["completed", W], ["failed", W], ["canceled", L]];
      for (const [to, by] of ends) {
        const card_id = await create(c, L, to);
        const inTime = c.lease(LEAST_MS);
        const { card } = await claim(c, W, to, 1, LEAST_MS);
        c.ok(inTime(await move(c, by, to, by === W ? card : { generation: card.generation }, to)));
        const shown = c.ok(await c.call(L, "get_card", { card_id }));
        c.equal(shown.state, to, `the state of the ${to} card`);
        for (const member of ["holder", "lease_expires_at"]) c.equal(shown[member], undefined, `${member} of the ${to} card`);
      }
      await c.sleep(OVER_MS);
      for (const [to] of ends) c.refused(await c.call(W, "heartbeat", { card_id: c.card(to), lease_epoch: 1 }, { note: `on the ${to} card` }), "illegal_transition");
      const found = (await c.drain(L)).filter(isExpiry(c));
      if (found.length > 0) throw new Failed(`card.expire for ${found[0]!.envelope.card.id}, which is over`);
    },
  },
} satisfies Record<string, CheckDef>;
