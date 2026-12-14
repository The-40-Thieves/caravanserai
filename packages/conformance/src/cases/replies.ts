// Section 16 item 8: reply rules (spec section 5.3) and cancel rules
// (section 5.1). Every refusal is checked by its error code and, for
// `invalid_reply`, by `details.reason` (section 10).
//
// Edges used (BASE_EDGES plus implied edges, section 5.4): alice assigns to
// bob and carol, so bob and carol may send progress/result to alice and
// alice may cancel to either. alice and bob exchange messages both ways.

import { afterEach, expect, test } from "bun:test";
import type { Agent, BoardHandle, Call, HostDriver } from "../driver";

type Env = Record<string, unknown>;

/** Send an envelope on board `b`; `v` and `board` are filled in. */
function send(b: BoardHandle, a: Agent, env: Env): Promise<Call> {
  return a.call("send", { envelope: { v: 1, board: b.board, payload: {}, ...env } });
}

function ok(r: Call): void {
  expect(r.out.error).toBeUndefined();
  expect(r.error).toBe(false);
}

function refused(r: Call, code: string): void {
  expect(r.error).toBe(true);
  expect(r.out.error).toBe(code);
}

function invalidReply(r: Call, reason: string): void {
  refused(r, "invalid_reply");
  expect(r.out.details?.reason).toBe(reason);
}

const assign = (id: string, to = "bob") => ({ message_id: id, recipient: to, kind: "assign", payload: { task: id } });
const result = (id: string, replyTo: string | undefined, status: unknown = "completed") => ({
  message_id: id,
  recipient: "alice",
  kind: "result",
  ...(replyTo === undefined ? {} : { reply_to: replyTo }),
  payload: { status },
});
const progress = (id: string, replyTo: string) => ({ message_id: id, recipient: "alice", kind: "progress", reply_to: replyTo, payload: {} });
const cancel = (id: string, target: string | undefined, to = "bob") => ({
  message_id: id,
  recipient: to,
  kind: "cancel",
  payload: target === undefined ? {} : { target },
});

export default function (driver: () => HostDriver): void {
  // Agents opened by setup, closed after every test even when an assertion fails.
  let opened: Agent[] = [];
  afterEach(async () => {
    await Promise.all(opened.map((a) => a.close().catch(() => {})));
    opened = [];
  });

  async function setup() {
    const b = await driver().board();
    const [alice, bob, carol] = [await b.agent("alice"), await b.agent("bob"), await b.agent("carol")];
    opened.push(alice, bob, carol);
    // Kept for tests that close explicitly; afterEach closes them regardless.
    return { b, alice, bob, carol, close: async () => {} };
  }

  // Rule 0.
  test("result without reply_to is invalid_reply / missing", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    invalidReply(await send(b, bob, result("r1", undefined)), "missing");
    await close();
  });

  test("progress without reply_to is invalid_reply / missing", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    invalidReply(await send(b, bob, { message_id: "p1", recipient: "alice", kind: "progress", payload: {} }), "missing");
    await close();
  });

  // Rule 1.
  test("reply to an unknown message_id is invalid_reply / not_found", async () => {
    const { b, bob, close } = await setup();
    invalidReply(await send(b, bob, result("r1", "nope")), "not_found");
    invalidReply(await send(b, bob, progress("p1", "nope")), "not_found");
    await close();
  });

  test("orphan reply: reply_to naming a message the recipient did not send is not_found", async () => {
    const { b, alice, bob, close } = await setup();
    // bob's own "x1" exists, but (alice, x1) does not.
    ok(await send(b, bob, { message_id: "x1", recipient: "alice", kind: "message" }));
    invalidReply(await send(b, bob, result("r1", "x1")), "not_found");
    // alice replying to her own assign: (bob, a1) does not exist.
    ok(await send(b, alice, assign("a1")));
    invalidReply(await send(b, alice, { message_id: "r2", recipient: "bob", kind: "message", reply_to: "a1" }), "not_found");
    await close();
  });

  // Rule 2.
  test("reply to an assign sent to someone else is invalid_reply / not_addressed", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1", "carol")));
    invalidReply(await send(b, bob, result("r1", "a1")), "not_addressed");
    invalidReply(await send(b, bob, progress("p1", "a1")), "not_addressed");
    await close();
  });

  // Rule 3.
  test("result or progress replying to a message is invalid_reply / kind_mismatch", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, { message_id: "m1", recipient: "bob", kind: "message" }));
    invalidReply(await send(b, bob, result("r1", "m1")), "kind_mismatch");
    invalidReply(await send(b, bob, progress("p1", "m1")), "kind_mismatch");
    await close();
  });

  test("result replying to a cancel is invalid_reply / kind_mismatch", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    ok(await send(b, alice, cancel("c1", "a1")));
    invalidReply(await send(b, bob, result("r1", "c1", "canceled")), "kind_mismatch");
    await close();
  });

  // Rule 4.
  test("a second terminal result is invalid_reply / closed", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    ok(await send(b, bob, result("r1", "a1", "completed")));
    invalidReply(await send(b, bob, result("r2", "a1", "failed")), "closed");
    await close();
  });

  test("any number of progress before the result commits; progress after it is closed", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    for (const id of ["p1", "p2", "p3", "p4"]) ok(await send(b, bob, progress(id, "a1")));
    ok(await send(b, bob, result("r1", "a1")));
    invalidReply(await send(b, bob, progress("p5", "a1")), "closed");
    await close();
  });

  test("each request closes independently", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    ok(await send(b, alice, assign("a2")));
    ok(await send(b, bob, result("r1", "a1")));
    ok(await send(b, bob, progress("p1", "a2")));
    ok(await send(b, bob, result("r2", "a2", "rejected")));
    invalidReply(await send(b, bob, result("r3", "a2")), "closed");
    await close();
  });

  test("a refused reply leaves the request open", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    refused(await send(b, bob, result("r1", "a1", "done")), "bad_envelope");
    ok(await send(b, bob, result("r2", "a1")));
    await close();
  });

  // Section 5.1: result status.
  test("result with each terminal status commits", async () => {
    const { b, alice, bob, close } = await setup();
    for (const status of ["completed", "failed", "canceled", "rejected"]) {
      ok(await send(b, alice, assign(`a-${status}`)));
      ok(await send(b, bob, result(`r-${status}`, `a-${status}`, status)));
    }
    await close();
  });

  test("result with payload.status outside the terminal states is bad_envelope", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    for (const [i, status] of ["working", "submitted", "COMPLETED", "", 1, null].entries()) {
      refused(await send(b, bob, result(`r${i}`, "a1", status)), "bad_envelope");
    }
    refused(await send(b, bob, { message_id: "r-none", recipient: "alice", kind: "result", reply_to: "a1", payload: {} }), "bad_envelope");
    await close();
  });

  // Section 5.3: reply_to on non-reply kinds.
  test("reply_to on assign is bad_envelope", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, bob, { message_id: "m1", recipient: "alice", kind: "message" }));
    refused(await send(b, alice, { ...assign("a1"), reply_to: "m1" }), "bad_envelope");
    await close();
  });

  test("reply_to on cancel is bad_envelope", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    ok(await send(b, bob, { message_id: "m1", recipient: "alice", kind: "message" }));
    refused(await send(b, alice, { ...cancel("c1", "a1"), reply_to: "m1" }), "bad_envelope");
    await close();
  });

  // Section 5.1: message with reply_to checks rules 1 and 2 only.
  test("message reply_to an unknown message is not_found", async () => {
    const { b, bob, close } = await setup();
    invalidReply(await send(b, bob, { message_id: "m1", recipient: "alice", kind: "message", reply_to: "nope" }), "not_found");
    await close();
  });

  test("message reply_to a message sent to someone else is not_addressed", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1", "carol")));
    invalidReply(await send(b, bob, { message_id: "m1", recipient: "alice", kind: "message", reply_to: "a1" }), "not_addressed");
    await close();
  });

  test("message reply_to skips rules 3 and 4: any kind, open or closed", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, { message_id: "m1", recipient: "bob", kind: "message" }));
    ok(await send(b, bob, { message_id: "m2", recipient: "alice", kind: "message", reply_to: "m1" }));
    ok(await send(b, alice, assign("a1")));
    ok(await send(b, bob, { message_id: "m3", recipient: "alice", kind: "message", reply_to: "a1" }));
    ok(await send(b, bob, result("r1", "a1")));
    ok(await send(b, bob, { message_id: "m4", recipient: "alice", kind: "message", reply_to: "a1" }));
    ok(await send(b, alice, { message_id: "m5", recipient: "bob", kind: "message", reply_to: "r1" }));
    await close();
  });

  // Section 5.1: cancel rules.
  test("cancel without payload.target is invalid_reply / cancel_target", async () => {
    const { b, alice, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    invalidReply(await send(b, alice, cancel("c1", undefined)), "cancel_target");
    await close();
  });

  test("cancel naming an unknown target is invalid_reply / cancel_target", async () => {
    const { b, alice, close } = await setup();
    invalidReply(await send(b, alice, cancel("c1", "nope")), "cancel_target");
    await close();
  });

  test("cancel naming a target that is not an assign is invalid_reply / cancel_target", async () => {
    const { b, alice, close } = await setup();
    ok(await send(b, alice, { message_id: "m1", recipient: "bob", kind: "message" }));
    invalidReply(await send(b, alice, cancel("c1", "m1")), "cancel_target");
    ok(await send(b, alice, assign("a1")));
    ok(await send(b, alice, cancel("c2", "a1")));
    invalidReply(await send(b, alice, cancel("c3", "c2")), "cancel_target");
    await close();
  });

  test("cancel naming an assign sent to a different recipient is invalid_reply / cancel_target", async () => {
    const { b, alice, close } = await setup();
    ok(await send(b, alice, assign("a1", "carol")));
    invalidReply(await send(b, alice, cancel("c1", "a1", "bob")), "cancel_target");
    await close();
  });

  test("cancel naming an assign from a different sender is invalid_reply / cancel_target", async () => {
    const { b, alice, carol, close } = await setup();
    await b.knobs({ allow: [["carol", "bob", "assign"]] });
    ok(await send(b, carol, assign("a1", "bob")));
    invalidReply(await send(b, alice, cancel("c1", "a1", "bob")), "cancel_target");
    await close();
  });

  test("cancel naming an assign that already has its result is invalid_reply / cancel_target", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    ok(await send(b, bob, progress("p1", "a1")));
    ok(await send(b, alice, cancel("c1", "a1")));
    ok(await send(b, bob, result("r1", "a1", "canceled")));
    invalidReply(await send(b, alice, cancel("c2", "a1")), "cancel_target");
    await close();
  });

  test("a second cancel for the same open target is allowed and the assign still closes once", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    ok(await send(b, alice, cancel("c1", "a1")));
    ok(await send(b, alice, cancel("c2", "a1")));
    ok(await send(b, bob, progress("p1", "a1")));
    ok(await send(b, bob, result("r1", "a1", "canceled")));
    invalidReply(await send(b, bob, result("r2", "a1", "canceled")), "closed");
    await close();
  });

  test("refused replies and cancels store nothing", async () => {
    const { b, alice, bob, close } = await setup();
    ok(await send(b, alice, assign("a1")));
    ok(await send(b, bob, result("r1", "a1")));
    const before = await b.dump();
    const inboxes = async () => Promise.all([alice, bob].map(async (a) => (await a.call("inbox", { board: b.board, limit: 200 })).out));
    const delivered = await inboxes();
    invalidReply(await send(b, bob, result("r2", "a1")), "closed");
    invalidReply(await send(b, bob, result("r3", "nope")), "not_found");
    invalidReply(await send(b, alice, cancel("c1", "a1")), "cancel_target");
    refused(await send(b, bob, result("r4", "a1", "working")), "bad_envelope");
    const after = await b.dump();
    // No receipt, no stored envelope and no delivery for any refused write.
    expect(after.receipts).toEqual(before.receipts);
    expect(after.envelopes).toEqual(before.envelopes);
    expect(await inboxes()).toEqual(delivered);
    await close();
  });
}
