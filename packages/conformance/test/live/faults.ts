// One fault for each check of the live run: a home that breaks the rule the
// check is for, and only that. A check without one is a type error, so there
// is none that cannot fail.

import { canonicalize, type Value } from "@caravanserai/jcs";
import { cascade } from "../../src/live/checks/steps";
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

/** The board gives out the receipt `seq` with something changed, in every answer that has it. `envelope` is there in an inbox only. */
export const receiptWith = (seq: number, change: (receipt: Answer["out"], envelope?: Answer["out"]) => void): Pick<Fault, "answer"> =>
  edits(
    () => true,
    (out) => {
      if (out.sig !== undefined && out.seq === seq) change(out);
      for (const { receipt, envelope } of out.items ?? []) if (receipt.seq === seq) change(receipt, envelope);
    },
  );

/** Canonical JSON, but with the names sorted by code point. */
function byCodePoint(value: Value): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return canonicalize(value);
  // Their order is the order of the bytes in UTF-8.
  const names = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return `{${names.map((name) => `${canonicalize(name)}:${byCodePoint(value[name]!)}`).join()}}`;
}

/** The worker's inbox answers a call that waits only once it is late. */
export const late: Pick<Fault, "answer"> = {
  async answer(real, { by, tool, args }) {
    if (by === "worker" && tool === "inbox" && args.wait_ms >= 20_000) await Bun.sleep(2_000);
    return real;
  },
};

/** A tool list whose inbox has no `wait_ms`. */
export const unlisted: Pick<Fault, "list"> = {
  list: (tools) =>
    tools.map((tool) => {
      const { wait_ms: _, ...properties } = (tool.inputSchema as { properties: Record<string, unknown> }).properties;
      return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
    }),
};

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
    says: /message by the lead to the worker \(a used message ID and another payload\): conflict with details\.stored: wanted "sha256:/,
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
    says: /result by the worker to the lead \(after the result completed\): wanted invalid_reply, got a receipt/,
    ...accepts(sends("worker", "result")),
  },
  "8.cancel-target": {
    says: /cancel by the lead to the worker \(of an assign from the reviewer\): wanted invalid_reply, got a receipt/,
    // It looks for the ID without its sender.
    answer: (real, call, { receipts }) =>
      sends("lead", "cancel")(call) && real.error && receipts.some((r) => r.sender === IDS.reviewer && r.message_id === call.args.envelope.payload.target) ? { error: false, out: receipts.at(-1)! } : real,
  },

  "9.cycle": {
    says: /link by the lead: cycle whose details\.path lacks \S+\.q /,
    ...misnames((_, { out }) => out.error === "cycle", (out) => (out.details.path = out.details.path.filter((id: string) => !id.endsWith(".q")))),
  },
  "9.undeclared": {
    says: /card\.create by the lead: wanted undeclared_prerequisite, got a receipt/,
    ...accepts(sends("lead", "card.create")),
  },
  "9.failed": {
    says: /card\.create by the lead \(on a rejected card\): wanted prerequisite_failed, got a receipt/,
    ...accepts(({ args }) => args.envelope?.card?.id.endsWith(".on-rejected")),
  },
  "9.duplicate": {
    says: /link by the lead: wanted duplicate_prerequisite, got a receipt/,
    ...accepts(({ tool }) => tool === "link"),
  },

  "10.generation": {
    says: /claim by the worker \(with the first generation\): wanted stale_generation, got a receipt/,
    // It refuses only a generation that is still to come.
    ...accepts(({ args }, { out }) => out.error === "stale_generation" && (args.generation ?? args.envelope.card.generation) < out.details.current),
  },
  "10.epoch": {
    says: /heartbeat by the worker: wanted stale_lease, got a receipt/,
    ...accepts(({ tool, args }) => tool === "heartbeat" && args.card_id.endsWith(".10.epoch.a")),
  },
  "10.reclaim": {
    says: /transition by the worker \(to completed\): wanted stale_lease, got a receipt/,
    ...accepts(({ by, tool }) => by === "worker" && tool === "transition"),
  },

  "11.ready": {
    says: /the cards that ready lists to the worker with no prerequisite completed: wanted \["p1","p2"\], got \["d","p1","p2"\]/,
    ...edits(({ tool }) => tool === "ready", ({ cards }) => {
      const p1 = cards.find((card: { id: string }) => card.id.endsWith(".11.ready.p1"));
      if (p1) cards.unshift({ ...p1, id: p1.id.replace(/p1$/, "d") });
    }),
  },
  "11.block": {
    says: /card\.cascade for \S+\.11\.block\.d, which waits with on_failure block/,
    async answer(real, { by, tool }) {
      if (by !== "lead" || tool !== "inbox" || real.error) return real;
      const failed = real.out.items.find(({ envelope }: { envelope: Answer["out"] }) => envelope.kind === "card.transition" && envelope.card.id.endsWith(".11.block.p"));
      if (!failed) return real;
      const { board, card } = failed.envelope;
      const made = { ...failed, envelope: await cascade(board, card.id.replace(/p$/, "d"), card.id) };
      return { error: false, out: { ...real.out, items: [made, ...real.out.items] } };
    },
  },
  "11.cascade-order": {
    says: /the order of the cascades: wanted/,
    ...edits(({ by, tool }) => by === "lead" && tool === "inbox", ({ items }) => {
      for (const { envelope } of items) if (envelope.kind === "card.cascade") envelope.card.id = envelope.card.id.replace(/[aB]$/, (name: string) => (name === "a" ? "B" : "a"));
    }),
  },
  "11.cascade-bytes": {
    says: /the card\.cascade of c1, member payload, member cause: wanted "\S+\.b1", got "\S+\.root"/,
    ...edits(({ by, tool }) => by === "lead" && tool === "inbox", ({ items }) => {
      // The first card that failed, in place of the one that this card waits on.
      for (const { envelope } of items) if (envelope.kind === "card.cascade") envelope.payload.cause = envelope.payload.cause.replace(/b1$/, "root");
    }),
  },

  "12.expires": {
    says: /the card\.expire, member payload, member lease_epoch: wanted 1, got 2/,
    ...edits(({ tool }) => tool === "inbox", ({ items }) => {
      for (const { envelope } of items) if (envelope.kind === "card.expire") envelope.payload.lease_epoch++;
    }),
  },
  "12.before-write": {
    says: /wanted one card\.expire in the inbox of the lead, got 0/,
    ...edits(({ tool }) => tool === "inbox", (out) => (out.items = out.items.filter(({ envelope }: { envelope: { kind: string } }) => envelope.kind !== "card.expire"))),
  },
  "12.waiting": {
    says: /claim by the reviewer: wanted it to be accepted, got not_ready/,
    ...refuses(({ by, tool }) => by === "reviewer" && tool === "claim", "not_ready"),
  },
  "12.terminal": {
    says: /holder of the completed card: wanted nothing, got "cv-worker"/,
    ...edits(({ tool }) => tool === "get_card", (out) => (out.holder = IDS.worker)),
  },

  "13.claim": {
    says: /claim by the reviewer: wanted role_denied, got a receipt/,
    ...accepts(({ by, tool }) => by === "reviewer" && tool === "claim"),
  },
  "13.complete": {
    says: /transition by the worker \(to completed\): wanted illegal_transition, got a receipt/,
    ...accepts(({ by, tool, args }) => by === "worker" && tool === "transition" && args.to === "completed"),
  },
  "13.no-reviewer": {
    says: /transition by the worker \(to review\): wanted illegal_transition, got a receipt/,
    ...accepts(({ by, tool }) => by === "worker" && tool === "transition"),
  },

  "14.segment": {
    says: /check 6 of section 8\.5: seq 4: sig/,
    ...receiptWith(4, (receipt) => (receipt.sig = `${receipt.sig[0] === "A" ? "B" : "A"}${receipt.sig.slice(1)}`)),
  },
  "14.start": {
    says: /prev of the receipt with seq 1: wanted "sha256:0+", got "sha256:1+"/,
    ...receiptWith(1, (receipt) => (receipt.prev = `sha256:${"1".repeat(64)}`)),
  },

  "16.heartbeat": {
    says: /the dseq of the message after a heartbeat: wanted 2, got 3/,
    ...edits(({ by, tool }) => by === "lead" && tool === "inbox", ({ items }) => {
      for (const item of items) if (item.envelope.kind === "message") item.dseq++;
    }),
  },
  "16.wake": {
    says: /a wake event for message with seq \d+ and dseq 1, which the lead has not in its inbox/,
    wake: (event) => [{ ...event, seq: (event.seq as number) + 1 }],
  },
  "16.wake-refused": {
    says: /a wake event for card\.heartbeat with seq \d+ and dseq 2, which the lead has not in its inbox/,
    // The write before the message was the heartbeat.
    wake: (event) => (event.kind === "message" ? [{ ...event, kind: "card.heartbeat", seq: (event.seq as number) - 1 }, event] : [event]),
  },

  "17.hash": {
    says: /the envelope hash in the receipt: wanted "sha256:/,
    async answer(real, call) {
      const { envelope } = call.args;
      if (!sends("lead", "message")(call) || envelope.payload["\ue000"] === undefined) return real;
      const text = byCodePoint({ ...envelope, sender: IDS.lead });
      return { error: false, out: { ...real.out, envelope: `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}` } };
    },
  },
  "17.refused": {
    says: /send by the lead \(with a lone surrogate\): wanted not_plain_json, got a receipt/,
    ...accepts(({ args }) => args.envelope?.payload?.text === "\ud800"),
  },
  "17.duplicate": {
    says: /send by the lead \(with a name twice\): wanted not_plain_json, got a receipt/,
    ...accepts(({ args }) => typeof args.envelope === "string"),
  },

  "21.record": {
    says: /the home record does not verify: sig/,
    record: (text) => JSON.stringify({ ...JSON.parse(text), since: 2 }),
  },

  "23.parties": {
    says: /get_card by the worker \(before the card is ready\): wanted unknown_card, got an answer/,
    answer: (real, { by, tool, args }) =>
      by === "worker" && tool === "get_card" && real.error ? { error: false, out: { id: args.card_id, state: "submitted", generation: 1, lease_epoch: 0, owner: IDS.lead, title: "d", prerequisites: [] } } : real,
  },
  "23.hidden": {
    says: /the refusal to the reviewer for a card that is hidden \(a card of others\), beside the one for no card, member message: wanted/,
    ...misnames(({ tool, args }) => tool === "get_card" && args.card_id.endsWith(".held"), (out) => (out.message = "this card is not for you")),
  },
  "23.passed-lease": {
    says: /the card after its lease, as the reviewer sees it, member state: wanted "submitted", got "working"/,
    ...edits(({ by, tool }) => by === "reviewer" && tool === "get_card", (out) => (out.state = "working")),
  },
  "24.retry": {
    says: /send: no_edge with details\.retry: wanted "no", got "same"/,
    ...misnames((_, { out }) => out.error === "no_edge", (out) => (out.details.retry = "same")),
  },
  "25.own-rows": {
    says: /the edges of the worker: whoami has send:message cv-someone, which is not in the policy/,
    // It makes a list of the `*`, and with it tells who else is there.
    ...edits(({ by, tool }) => by === "worker" && tool === "whoami", (out) => {
      out.edges = out.edges.flatMap((e: { action: string; resource: string }) => (e.resource === "*" ? [IDS.lead, IDS.reviewer, "cv-someone"].map((resource) => ({ ...e, resource })) : [e]));
    }),
  },
  "25.no-one-else": {
    says: /whoami by the outsider \(for the lead\): wanted bad_request, got an answer/,
    answer: (real, { tool, args }) =>
      tool === "whoami" && args.agent !== undefined ? { error: false, out: { agent: args.agent, board: args.board, inbox: { cursor: 0, waiting: 0 }, edges: [{ action: "send:message", resource: IDS.worker }], complete: true } } : real,
  },
  "26.same-cards": {
    says: /the cards that list_cards shows to the reviewer, beside get_card: wanted/,
    ...edits(({ by, tool, args }) => by === "reviewer" && tool === "list_cards" && args.role === undefined && /\.26\.same-cards\.$/.test(args.after), ({ cards }) => {
      cards.splice(-1, 0, { id: cards[0].id.replace(/held$/, "waits"), state: "submitted", generation: 1, title: "waits", owner: IDS.lead });
    }),
  },
  "26.pages": {
    says: /the cards on the pages of list_cards by role owner so far: wanted/,
    ...edits(({ tool, args }) => tool === "list_cards" && /\.26\.pages\.T10$/.test(args.after), (out) => {
      out.cards = [{ ...out.cards[0], id: out.next.replace(/a$/, "T10") }, out.cards[0]];
      out.next = out.cards[1].id;
    }),
  },

  "27.arrives": { says: /an inbox call that waited was held for \d+ ms after the delivery was there, and one without a wait took \d+ ms/, ...late },
  "27.not-held": { says: /inbox by the worker \(\{"wait_ms":20000\}\): the answer took \d+ ms, and \d+ ms without a wait, with a delivery there from the start/, ...late },
  "27.same-page": {
    says: /the page with \{"seen":1\}, beside one without, member items: wanted .*, got \[\]/,
    ...edits(({ tool, args }) => tool === "inbox" && args.seen !== undefined, ({ items }) => items.shift()),
  },
  "27.range": {
    says: /inbox by the worker \(\{"wait_ms":50001\}\): wanted bad_request, got an answer/,
    answer: (real, { tool, args }) => (tool === "inbox" && args.wait_ms > 50_000 ? { error: false, out: { epoch: "0".repeat(26), cursor: 0, items: [] } } : real),
  },
  "27.unlisted": { says: /inbox by the worker \(with wait_ms, which its tool list does not have\): wanted bad_request, got an answer/, ...unlisted },
};

/** Good homes of their own, for the checks that the shared one cannot show. */
export const GOOD: Partial<Record<CheckId, Partial<Fault>>> = {
  // It needs a board that no run has written to.
  "14.start": {},
  "27.unlisted": {
    ...unlisted,
    answer: (real, { tool, args }) => (tool === "inbox" && args.wait_ms !== undefined ? { error: true, out: { error: "bad_request", message: "unknown argument wait_ms", details: { path: "wait_ms", retry: "changed" } } } : real),
  },
};
