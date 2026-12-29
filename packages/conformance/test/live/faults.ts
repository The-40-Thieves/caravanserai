// One fault for each check of the live run: a home that breaks the rule the
// check is for, and only that. A check without one is a type error, so there
// is none that cannot fail.

import type { CheckId } from "../../src/live/items";
import { type Answer, type Fault, IDS, type ToolCall } from "./home";

export type { Fault } from "./home";

type Match = (call: ToolCall) => boolean;

/** The server takes a write that it must refuse: it answers with the last receipt it gave. */
export const accepts = (match: Match): Pick<Fault, "answer"> => ({
  answer: (real, call, { receipts }) => (real.error && match(call) && receipts.length > 0 ? { error: false, out: receipts.at(-1)! } : real),
});

/** The server refuses what it must take. */
export const refuses = (match: Match, error: string, details: object = {}): Pick<Fault, "answer"> => ({
  answer: (real, call) => (!real.error && match(call) ? { error: true, out: { error, message: "a fault", details } } : real),
});

/** The server gives a good answer with something changed. `change` gets a copy. */
export const edits = (match: Match, change: (out: Answer["out"], call: ToolCall) => void): Pick<Fault, "answer"> => ({
  answer(real, call) {
    if (real.error || !match(call)) return real;
    const out = structuredClone(real.out);
    change(out, call);
    return { error: false, out };
  },
});

export const FAULTS: Record<CheckId, Fault> = {
  "2.no-edge": {
    says: /message by the outsider to the lead: wanted no_edge, got a receipt/,
    edges: (rows) => [...rows, { subject: IDS.outsider, action: "send:message", resource: IDS.lead }],
  },
};
