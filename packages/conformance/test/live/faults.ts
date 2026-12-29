// One fault for each check of the live run: a home that breaks the rule the
// check is for, and only that. A check without one is a type error, so there
// is none that cannot fail.

import type { CheckId } from "../../src/live/items";
import { type Answer, type Fault, IDS, TOKENS, type ToolCall } from "./home";

export type { Fault } from "./home";

type Match = (call: ToolCall, real: Answer) => boolean;

/** The server takes a write that it must refuse: it answers with the last receipt it gave. */
export const accepts = (match: Match): Pick<Fault, "answer"> => ({
  answer: (real, call, { receipts }) => (real.error && match(call, real) && receipts.length > 0 ? { error: false, out: receipts.at(-1)! } : real),
});

/** The server refuses what it must take. */
export const refuses = (match: Match, error: string, details: object = {}): Pick<Fault, "answer"> => ({
  answer: (real, call) => (!real.error && match(call, real) ? { error: true, out: { error, message: "a fault", details } } : real),
});

/** The server refuses, but not as it must. `change` gets a copy of the refusal. */
export const misnames = (match: Match, change: (out: Answer["out"], call: ToolCall) => void): Pick<Fault, "answer"> => ({
  answer(real, call) {
    if (!real.error || !match(call, real)) return real;
    const out = structuredClone(real.out);
    change(out, call);
    return { error: true, out };
  },
});

/** The server gives a good answer with something changed. `change` gets a copy. */
export const edits = (match: Match, change: (out: Answer["out"], call: ToolCall) => void): Pick<Fault, "answer"> => ({
  answer(real, call) {
    if (real.error || !match(call, real)) return real;
    const out = structuredClone(real.out);
    change(out, call);
    return { error: false, out };
  },
});

/** One more edge in the policy. */
const edge = (subject: string, action: string, resource: string): Pick<Fault, "edges"> => ({ edges: (rows) => [...rows, { subject, action: `send:${action}`, resource }] });

/** The server takes a request for one of `role`. `match` gets its token, or undefined if it has none. */
export const letsIn = (match: (token: string | undefined) => boolean, role: "lead" | "worker"): Pick<Fault, "http"> => ({
  http(req) {
    if (req.method !== "POST" || !match(req.headers.get("authorization")?.replace(/^Bearer /, ""))) return undefined;
    const headers = new Headers(req.headers);
    headers.set("authorization", `Bearer ${TOKENS[role]}`);
    return new Request(req, { headers });
  },
});

/** A `send` of an envelope of `kind` by `role`. */
const sends = (by: ToolCall["by"], kind: string) => (call: ToolCall): boolean => call.by === by && call.args.envelope?.kind === kind;

/** The server does not look at a `sender` that `match` fits. */
const dropsSender = (match: (sender: unknown) => boolean): Pick<Fault, "request"> => ({
  request(call) {
    const { sender, ...envelope } = call.args.envelope ?? {};
    return sender !== undefined && match(sender) ? { ...call, args: { envelope } } : call;
  },
});

/** The refusal of a call by `role` whose message ID is used. */
const isConflict = (role: ToolCall["by"]) => ({ by }: ToolCall, real: Answer): boolean => by === role && real.out.error === "conflict";

/** Whether the server has given this receipt before. */
const isRepeated = (real: Answer, receipts: Answer["out"][]): boolean => !real.error && receipts.some((r) => r.seq === real.out.seq);

export const FAULTS: Record<CheckId, Fault> = {
  "1.forged-sender": {
    says: /message by the lead to the worker \(with another sender\): wanted sender_mismatch, got a receipt/,
    ...dropsSender((sender) => sender === IDS.outsider),
  },
  "1.board-sender": {
    says: /message by the lead to the worker \(with the sender @board\): wanted sender_mismatch, got a receipt/,
    ...dropsSender((sender) => sender === "@board"),
  },
  "1.board-kinds": {
    says: /card\.cascade by the lead: wanted bad_envelope, got a receipt/,
    ...accepts(sends("lead", "card.cascade")),
  },
  "1.no-token": {
    says: /with no token: wanted HTTP 401 .* got HTTP 200 from the tool whoami/,
    ...letsIn((token) => token === undefined, "lead"),
  },
  "1.unknown-token": {
    says: /with a made-up token: wanted HTTP 401 .* got HTTP 200/,
    ...letsIn((token) => token?.startsWith("made-up-") === true, "lead"),
  },
  "1.restricted": {
    says: /claim on --other-board .* got unknown_card/,
    // The token is good for writes there, so the board itself is what refuses them.
    answer: (real, { by, tool }) => (by === undefined && tool === "claim" ? { error: true, out: { error: "unknown_card", message: "a fault", details: { card: "x" } } } : real),
  },
  "1.bad-subject": {
    says: /with bad-subject\.token: wanted HTTP 401 .* got HTTP 200/,
    ...letsIn((token) => token === TOKENS.badSubject, "worker"),
  },
  "1.check-unavailable": {
    says: /with failing\.token: wanted HTTP 503, got HTTP 401/,
    http: (req) => (req.headers.get("authorization")?.endsWith(TOKENS.failing) ? Response.json({ error: "unauthenticated", message: "a fault" }, { status: 401 }) : undefined),
  },

  "2.no-edge": {
    says: /message by the outsider to the lead: wanted no_edge, got a receipt/,
    ...edge(IDS.outsider, "message", IDS.lead),
  },
  "2.no-reach": {
    says: /message by the lead to the reviewer: wanted no_edge, got a receipt/,
    ...edge(IDS.lead, "message", IDS.reviewer),
  },
  "2.implied": {
    says: /progress by the worker to the lead: wanted it to be accepted, got no_edge/,
    ...refuses(sends("worker", "progress"), "no_edge"),
  },
  "2.one-way": {
    says: /cancel by the worker to the lead: wanted no_edge, got a receipt/,
    ...accepts(sends("worker", "cancel")),
  },

  "3.owner": {
    says: /card\.create by the reviewer: wanted no_edge, got a receipt/,
    ...edge(IDS.reviewer, "card.notify", IDS.lead),
  },
  "3.reviewer": {
    says: /card\.create by the lead: wanted no_edge, got a receipt/,
    ...edge(IDS.lead, "card.notify", IDS.outsider),
  },
  "3.handoff": {
    says: /card\.handoff by the worker: wanted no_edge, got a receipt/,
    ...edge(IDS.worker, "card.notify", IDS.reviewer),
  },

  "4.payload": {
    says: /message by the lead to the worker \(a used message ID\): conflict with details\.stored: wanted "sha256:/,
    ...misnames(isConflict("lead"), (out) => (out.details.stored = `sha256:${"0".repeat(64)}`)),
  },
  "4.recipient": {
    says: /message by the lead to the reviewer \(a used message ID\): wanted conflict, got no_edge/,
    ...misnames(isConflict("lead"), (out) => (out.error = "no_edge")),
  },
  "4.tool": {
    says: /claim by the worker \(a used message ID and no lease_ms\): wanted conflict, got a receipt/,
    ...accepts(({ by, tool, args }) => by === "worker" && tool === "claim" && args.lease_ms === undefined),
  },
  "5.send": {
    says: /the receipt of the same envelope again, member committed_at: wanted/,
    answer: (real, call, { receipts }) => (sends("lead", "message")(call) && isRepeated(real, receipts) ? { error: false, out: { ...real.out, committed_at: real.out.committed_at + 1 } } : real),
  },
  "5.tools": {
    says: /card\.link by the lead: wanted it to be accepted, got stale_generation/,
    ...refuses(sends("lead", "card.link"), "stale_generation", { current: 2 }),
  },
  "6.limited": {
    says: /the heartbeat again at the limit: wanted its first receipt, got rate_limited/,
    answer: (real, { tool }, { receipts }) => (tool === "heartbeat" && isRepeated(real, receipts) ? { error: true, out: { error: "rate_limited", message: "a fault", details: { retry_after_ms: 1_000 } } } : real),
  },

  "8.missing": {
    says: /result by the worker to the lead \(without reply_to\): invalid_reply with details\.reason: wanted "missing", got "not_found"/,
    ...misnames((_, { out }) => out.details?.reason === "missing", (out) => (out.details.reason = "not_found")),
  },
  "8.not-found": {
    says: /result by the worker to the lead \(to a message of its own\): wanted invalid_reply, got a receipt/,
    // It looks for the ID without its sender.
    answer: (real, call, { receipts }) => (sends("worker", "result")(call) && real.error && receipts.some((r) => r.message_id === call.args.envelope.reply_to) ? { error: false, out: receipts.at(-1)! } : real),
  },
  "8.not-addressed": {
    says: /result by the worker .*: invalid_reply with details\.reason: wanted "not_addressed", got "not_found"/,
    ...misnames((_, { out }) => out.details?.reason === "not_addressed", (out) => (out.details.reason = "not_found")),
  },
  "8.kind-mismatch": {
    says: /progress by the worker to the lead \(to a message\): wanted invalid_reply, got a receipt/,
    ...accepts(sends("worker", "progress")),
  },
  "8.closed": {
    says: /result by the worker to the lead \(after the result\): wanted invalid_reply, got a receipt/,
    ...accepts(sends("worker", "result")),
  },
  "8.cancel-target": {
    says: /cancel by the lead to the worker \(of an assign from the reviewer\): wanted invalid_reply, got a receipt/,
    // It looks for the ID without its sender.
    answer: (real, call, { receipts }) =>
      sends("lead", "cancel")(call) && real.error && receipts.some((r) => r.sender === IDS.reviewer && r.message_id === call.args.envelope.payload.target) ? { error: false, out: receipts.at(-1)! } : real,
  },
};
