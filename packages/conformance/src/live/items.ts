// The items of spec/v1.md section 16, and the parts of them that a run from
// outside cannot check. A part that is missing here would make its item look
// better than it is.

import retries from "../../../../spec/error-retry.json";
import type { Seen } from "./agent";
import type { ReasonKind } from "./outcome";

export { CHECKS, type CheckId } from "./checks/index";

/** Every item, with a short title. The report goes by this list, not by its results. */
export const ITEMS: Readonly<Record<number, string>> = {
  1: "A sender cannot be forged, and a token is good only where it should be",
  2: "A kind with no edge is refused, and implied edges work",
  3: "Naming another agent on a card needs an edge",
  4: "The same message ID with other bytes is a conflict",
  5: "The same envelope again gets its first receipt",
  6: "It gets it without its edge and at a limit too",
  7: "A write inside another write is refused",
  8: "A wrong reply is refused with its reason",
  9: "A wrong prerequisite is refused",
  10: "A stale generation and a stale lease epoch are refused",
  11: "Cards become ready, stay blocked and cascade in order",
  12: "A passed lease is expired before the next write",
  13: "A card with a reviewer needs the review",
  14: "The receipt chain verifies",
  15: "A held write commits after its approval",
  16: "Wake events follow commits, and heartbeats have none",
  17: "Canonical bytes match the shared vectors",
  18: "A wrong federation frame is dropped",
  19: "A machine speaks only for the agents it may",
  20: "A moved board refuses writes and keeps its receipts",
  21: "Home records verify, and the newest one counts",
  22: "An agent on another machine can read the board",
  23: "A card is shown only to those who may see it",
  24: "Every refusal says whether to repeat the call",
  25: "whoami shows the caller's own edges",
  26: "list_cards shows the cards that get_card shows",
  27: "A wait for a delivery follows its rules, or is refused",
};

/** How many receipts all checks write together, about. */
export const RECEIPTS = 340;
/** How long all checks take together, about, with a server on the same machine. Most of it is waiting for real leases. */
export const SECONDS = 20;

/** A part of an item that no check covers. */
export interface Gap {
  id: string;
  item: number;
  title: string;
  kind: ReasonKind;
  /** Why, or how to tell from what the run has seen. */
  reason: string | ((seen: Seen) => string);
}

/** The codes that a whole run against a good server may not meet. */
const RARE = ["unauthenticated", "moved", "home_unreachable", "rate_limited", "approval_denied", "approval_pending", "reentrant_write"];

/** The codes of section 10 that no tool of the run has answered with. */
function unmet(seen: Seen): string {
  const met = new Set(seen.refusals.map(({ out }) => out.error));
  const codes = Object.keys(retries.codes).filter((code) => !met.has(code));
  if (codes.length === 0) return "every code was met, but not with every value in its details";
  const why = codes.every((code) => RARE.includes(code)) ? ". They need more tokens, another policy, a limit, a board that has moved or a fault in the server" : "";
  return `these codes were not met: ${codes.join(", ")}${why}`;
}

const FEDERATION = "federation frames are not on this endpoint";

export const GAPS: readonly Gap[] = [
  { id: "6.revoked", item: 6, title: "The same envelope after its edge is gone", kind: "needs_setup", reason: "an operator would have to remove an edge during the run" },
  { id: "7.reentrant", item: 7, title: "A write inside another", kind: "needs_hook", reason: "no client can start a write inside another" },
  { id: "12.replayed", item: 12, title: "An expiry that is written again", kind: "needs_hook", reason: "only the board writes expiries" },
  { id: "12.stale-epoch", item: 12, title: "An expiry for a stale epoch", kind: "needs_hook", reason: "only the board writes expiries" },
  { id: "12.expiry-alone", item: 12, title: "An expiry that starts no other", kind: "needs_hook", reason: "the order of two passed leases inside the server cannot be told from outside" },
  { id: "14.tamper", item: 14, title: "A changed receipt is refused", kind: "other_surface", reason: "this is a rule for the code that verifies a chain. Run the vectors in spec/vectors against yours" },
  { id: "15.hold", item: 15, title: "A held write", kind: "needs_setup", reason: "needs a policy that holds a message and someone to approve it" },
  { id: "15.deny", item: 15, title: "A denied write", kind: "needs_setup", reason: "needs a policy that denies a message" },
  { id: "16.before-commit", item: 16, title: "No event before the commit", kind: "needs_hook", reason: "whether the event is sent before the commit cannot be told from outside" },
  { id: "17.vectors", item: 17, title: "The shared vectors", kind: "other_surface", reason: "run spec/vectors in every implementation that hashes" },
  { id: "18.frames", item: 18, title: "Wrong frames", kind: "other_surface", reason: FEDERATION },
  { id: "19.peer-policy", item: 19, title: "A machine without the right", kind: "other_surface", reason: FEDERATION },
  { id: "20.moved", item: 20, title: "A board that has moved", kind: "needs_setup", reason: "needs a board that has moved, and a write saved from before the move. This command never moves a board" },
  { id: "21.choice", item: 21, title: "The choice between two records", kind: "other_surface", reason: "choosing between two records is the reader's part" },
  { id: "22.query", item: 22, title: "Reading in frames", kind: "other_surface", reason: FEDERATION },
  { id: "24.other-codes", item: 24, title: "The codes that the run did not meet", kind: "needs_setup", reason: unmet },
  { id: "25.incomplete", item: 25, title: "A list of edges that is not complete", kind: "needs_setup", reason: "needs a policy that cannot list its edges, or one with too many of them" },
];
