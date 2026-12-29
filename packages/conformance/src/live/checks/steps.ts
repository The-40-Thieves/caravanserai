// Steps that several checks take, and the envelopes that only the board
// makes (section 6.6).

import { canonicalize } from "@caravanserai/jcs";
import { type Agent, type Call, NO_ANSWER, type Out } from "../agent";
import type { Ctx, Envelope } from "../context";
import { Failed, NotChecked } from "../outcome";

/** For a claim whose lease must not end: longer than a run, and less than the 30 minutes that a host may allow at most. */
export const LONG_MS = 900_000;
/** For a card that gets a heartbeat: a host may refuse one until a part of the lease has gone, and a part of this is not long. */
export const SHORT_MS = 5_000;
/** The shortest lease there is (section 6.4), for the checks that wait for its end. */
export const LEAST_MS = 1_000;
/** How long after the answer to its claim such a lease is over. */
export const OVER_MS = 1_300;

/** The arguments of `send` for an envelope that is text. */
export const argsOf = (envelope: string): string => `{"envelope":${envelope}}`;

/** Fails, or could not tell when the server is in trouble. */
export const otherStatus = (status: number, text: string, trouble = NO_ANSWER): Error => (trouble.includes(status) ? new NotChecked("not_reached", text) : new Failed(text));

/** Create this check's card `name`. Returns its ID. */
export async function create(c: Ctx, by: Agent, name: string, payload?: object): Promise<string> {
  c.ok(await c.send(by, c.create(name, payload)));
  return c.card(name);
}

/** The `prerequisites` of a card that waits on this check's cards `names`. */
export const waitsOn = (c: Ctx, on_failure: "block" | "cancel", ...names: string[]) => ({ prerequisites: names.map((name) => ({ card: c.card(name), on_failure })) });

/** Claim this check's card `name`. Returns the receipt. */
export async function claim(c: Ctx, by: Agent, name: string, generation: number, lease_ms = LONG_MS): Promise<Out> {
  return c.ok(await c.call(by, "claim", { card_id: c.card(name), generation, lease_ms }));
}

/** Send a `transition` of this check's card `name`. `at` has the generation, and for its holder the lease epoch. */
export function move(c: Ctx, by: Agent, name: string, at: { generation: number; lease_epoch?: number }, to: string, more: { awaiting?: string } = {}): Promise<Call> {
  const { generation, lease_epoch } = at;
  return c.call(by, "transition", { card_id: c.card(name), generation, ...(lease_epoch !== undefined && { lease_epoch }), to, ...more }, { note: `to ${more.awaiting ?? to}` });
}

/** Claim this check's card `name` and move it on, to a state that ends the lease. Returns the last receipt. */
export async function claimAnd(c: Ctx, by: Agent, name: string, generation: number, to: string): Promise<Out> {
  const { card } = await claim(c, by, name, generation);
  return c.ok(await move(c, by, name, card, to));
}

/** The names of this check's cards that `ready` lists to `agent`. */
export async function ready(c: Ctx, agent: Agent): Promise<string[]> {
  const own = c.card("");
  const { cards } = c.ok(await c.call(agent, "ready", { limit: 200 }));
  return cards.flatMap(({ id }: Out) => (id.startsWith(own) ? [id.slice(own.length)] : []));
}

/** `sha(x)` of section 2 for a text. */
async function sha(text: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");
}

/** The `card.expire` for the lease `lease_epoch` of a card. */
export async function expiry(board: string, card: string, lease_epoch: number): Promise<Envelope> {
  return { v: 1, board, sender: "@board", recipient: "@board", message_id: `board.expire.${await sha(card)}.${lease_epoch}`, kind: "card.expire", card: { id: card }, payload: { lease_epoch } };
}

/** The `card.cascade` of `card`, which waits on `cause`. */
export async function cascade(board: string, card: string, cause: string): Promise<Envelope> {
  return { v: 1, board, sender: "@board", recipient: "@board", message_id: `board.cascade.${await sha(canonicalize([card, cause]))}`, kind: "card.cascade", card: { id: card }, payload: { cause, reason: "prerequisite_failed" } };
}
