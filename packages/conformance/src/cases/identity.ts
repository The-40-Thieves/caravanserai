// Section 16 items 1 to 3: who the sender is, which edges let it write, and
// the card.notify edge for naming another agent on a card. Every refusal is
// also checked to have stored nothing (section 1: no seq, no receipt).

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Agent, BoardHandle, Call, HostDriver } from "../driver";
import { need, optionalTest } from "../optional";
import { THROWING_TOKEN } from "../policy";

type Env = Record<string, unknown>;

const msg = (b: BoardHandle, message_id: string, recipient: string, extra: Env = {}): Env => ({
  v: 1,
  board: b.board,
  message_id,
  recipient,
  kind: "message",
  payload: {},
  ...extra,
});

const create = (b: BoardHandle, message_id: string, id: string, payload: Env = {}): Env => ({
  v: 1,
  board: b.board,
  message_id,
  recipient: "@board",
  kind: "card.create",
  card: { id },
  payload: { title: id, ...payload },
});

const send = (a: Agent, envelope: Env) => a.call("send", { envelope });

const refused = (r: Call, code: string, details?: Env) => {
  expect(r.error).toBe(true);
  expect(r.out.error).toBe(code);
  if (details) expect(r.out.details).toMatchObject(details);
};

const ok = (r: Call) => {
  if (r.error) throw new Error(`expected a receipt, got ${JSON.stringify(r.out)}`);
  expect(r.out).toHaveProperty("seq");
};

/** Receipts stored on the board so far. */
const count = async (b: BoardHandle) => (await b.dump()).receipts.length;

/**
 * Connect with a raw token and try one call, by default a send. The transport
 * surfaces a host's HTTP refusal as a thrown error, at connect or at the call.
 */
async function tryToken(
  b: BoardHandle,
  token: string,
  call = (agent: Agent) => send(agent, msg(b, `tok-${token}`, "bob")),
): Promise<{ thrown: string; status?: unknown } | Call> {
  let agent: Agent;
  try {
    agent = await b.withToken(token);
  } catch (e) {
    return { thrown: String(e), status: (e as { code?: unknown }).code };
  }
  try {
    return await call(agent);
  } catch (e) {
    return { thrown: String(e), status: (e as { code?: unknown }).code };
  } finally {
    await agent.close().catch(() => {});
  }
}

/**
 * The token check itself refused: an HTTP 401 with the section 10 error
 * object, before any tool ran. An `unauthenticated` tool error is not enough:
 * the core refuses a bad agent id too, so it would hide a host that passes on
 * a subject its token check must refuse (section 14).
 */
function expectUnauthenticated(r: { thrown: string; status?: unknown } | Call): void {
  if (!("thrown" in r)) throw new Error(`the token was let through to a tool: ${JSON.stringify(r)}`);
  expect(r.status).toBe(401);
  expect(r.thrown).toContain('"error":"unauthenticated"');
}

export default function (driver: () => HostDriver): void {
  // ---- Item 1: sender, @board, board-generated kinds, token grammar ----

  test("1: a forged sender is refused with sender_mismatch and stores nothing", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    refused(await send(alice, msg(b, "forged", "bob", { sender: "bob" })), "sender_mismatch");
    // Forging an agent with no token at all is the same refusal.
    refused(await send(alice, msg(b, "forged-2", "bob", { sender: "dave" })), "sender_mismatch");
    expect(await count(b)).toBe(0);
    // The same message_id with the true sender commits: the refusal kept nothing.
    ok(await send(alice, msg(b, "forged", "bob", { sender: "alice" })));
    await alice.close();
  });

  test("1: an absent sender is filled in from the token", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    ok(await send(alice, msg(b, "m1", "bob")));
    const dump = await b.dump();
    expect(dump.envelopes).toHaveLength(1);
    expect(JSON.parse(dump.envelopes[0]!)).toMatchObject({ sender: "alice", message_id: "m1" });
    await alice.close();
  });

  test("1: a client envelope with sender @board is refused", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    refused(await send(alice, msg(b, "as-board", "bob", { sender: "@board" })), "sender_mismatch");
    refused(await send(alice, { ...create(b, "as-board-create", "C1"), sender: "@board" }), "sender_mismatch");
    expect(await count(b)).toBe(0);
    await alice.close();
  });

  test("1: board-generated kinds from a client are refused", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    ok(await send(alice, create(b, "c1", "C1")));
    ok(await alice.call("claim", { board: b.board, message_id: "k1", card_id: "C1", generation: 1, lease_ms: 60_000 }));
    const before = await count(b);

    const cardId = "C1";
    const digest = createHash("sha256").update(cardId, "utf8").digest("hex");
    const expire = {
      v: 1,
      board: b.board,
      recipient: "@board",
      kind: "card.expire",
      card: { id: cardId },
      payload: { lease_epoch: 1 },
    };
    const cascade = {
      v: 1,
      board: b.board,
      recipient: "@board",
      kind: "card.cascade",
      card: { id: cardId },
      payload: { cause: "C0", reason: "prerequisite_failed" },
    };
    // Shape is checked before sender (section 7 step 2), so each is bad_envelope:
    // with an ordinary message_id, with the board's own bytes, and claiming @board.
    for (const env of [
      { ...expire, message_id: "fake-expire" },
      { ...expire, message_id: `board.expire.${digest}.1` },
      { ...expire, message_id: `board.expire.${digest}.1`, sender: "@board" },
      { ...cascade, message_id: "fake-cascade" },
      { ...cascade, message_id: "fake-cascade-2", sender: "@board" },
    ]) {
      refused(await send(alice, env), "bad_envelope");
    }
    expect(await count(b)).toBe(before);
    // The lease is untouched: alice still holds it and can heartbeat.
    ok(await alice.call("heartbeat", { board: b.board, message_id: "h1", card_id: "C1", lease_epoch: 1 }));
    await alice.close();
  });

  test("1: a token whose subject is outside the agent_id grammar is refused (unauthenticated)", async () => {
    const b = await driver().board();
    expectUnauthenticated(await tryToken(b, "tok-bad"));
    expect(await count(b)).toBe(0);
  });

  test("1: the tok-board token (subject @board) is refused (unauthenticated)", async () => {
    const b = await driver().board();
    expectUnauthenticated(await tryToken(b, "tok-board"));
    expect(await count(b)).toBe(0);
  });

  test("1: an unknown token is refused (unauthenticated)", async () => {
    const b = await driver().board();
    expectUnauthenticated(await tryToken(b, "tok-nobody"));
    expect(await count(b)).toBe(0);
  });

  test("1: a token check that throws fails closed with 503, not 401 (section 14)", async () => {
    const b = await driver().board();
    const r = await tryToken(b, THROWING_TOKEN);
    expect("thrown" in r && r.status).toBe(503);
    expect(await count(b)).toBe(0);
  });

  optionalTest("1: a token for one board reads and writes no other board", async () => {
    const a = await driver().board();
    const b = await driver().board();
    const token = await need(a, "boardToken")("bob");
    // On B, the same agent has a message waiting and a card to claim.
    const alice = await b.agent("alice");
    ok(await send(alice, msg(b, "m1", "bob")));
    ok(await send(alice, create(b, "c1", "C1")));
    const bob = await b.agent("bob");
    const waiting = (await bob.call("inbox", { board: b.board })).out;
    expect(waiting.items).toHaveLength(1);
    const before = await count(b);

    // At B's own endpoint and at A's, every call naming B is refused, either
    // by the token check or by a tool that does not serve B to this token.
    for (const at of [b, a]) {
      for (const [tool, args] of [
        ["send", { envelope: msg(b, "crossed", "alice") }],
        ["claim", { board: b.board, message_id: "crossed-claim", card_id: "C1", generation: 1 }],
        ["inbox", { board: b.board }],
        ["ready", { board: b.board }],
        ["get_card", { board: b.board, card_id: "C1" }],
        ["list_cards", { board: b.board }],
        ["whoami", { board: b.board }],
        ["ack", { board: b.board, epoch: waiting.epoch, through: waiting.items[0].dseq }],
      ] as const) {
        const r = await tryToken(at, token, (agent) => agent.call(tool, args));
        const refusal = "thrown" in r ? r.thrown : JSON.stringify(r.error && r.out);
        expect(`${tool}: ${refusal}`).toMatch(/"error":"(?:unauthenticated|wrong_board)"/);
      }
    }
    expect(await count(b)).toBe(before);
    expect((await bob.call("inbox", { board: b.board })).out).toEqual(waiting);

    // The token is good on its own board.
    const own = await a.withToken(token);
    ok(await send(own, msg(a, "own", "alice")));
    expect(JSON.parse((await a.dump()).envelopes[0]!)).toMatchObject({ sender: "bob", message_id: "own" });
    for (const agent of [alice, bob, own]) await agent.close();
  });

  test("1: a valid agent token connects and writes as that agent", async () => {
    const b = await driver().board();
    const alice = await b.withToken("tok-alice");
    ok(await send(alice, msg(b, "raw", "bob")));
    expect(JSON.parse((await b.dump()).envelopes[0]!)).toMatchObject({ sender: "alice" });
    await alice.close();
  });

  // ---- Item 25: whoami ----

  test("25: whoami shows an agent its own edges, as the policy in force has them", async () => {
    const b = await driver().board();
    const [alice, dave] = [await b.agent("alice"), await b.agent("dave")];
    const whoami = async (agent: Agent) => (await agent.call("whoami", { board: b.board })).out;
    const own = [
      ["send:assign", "bob"],
      ["send:assign", "carol"],
      ["send:card.claim", "@board"],
      ["send:card.create", "@board"],
      ["send:card.handoff", "@board"],
      ["send:card.heartbeat", "@board"],
      ["send:card.link", "@board"],
      ["send:card.notify", "bob"],
      ["send:card.notify", "carol"],
      ["send:card.transition", "@board"],
      ["send:message", "bob"],
    ].map(([action, resource]) => ({ action, resource }));
    const inbox = { cursor: 0, waiting: 0 };
    expect(await whoami(alice)).toEqual({ agent: "alice", board: b.board, inbox, edges: own, complete: true });
    expect(await whoami(dave)).toEqual({ agent: "dave", board: b.board, inbox, edges: [], complete: true });
    // No argument names another agent.
    refused(await dave.call("whoami", { board: b.board, agent: "alice" }), "bad_request", { path: "agent" });
    expect(await count(b)).toBe(0);

    // An edge taken away is off the list, and the call it allowed is refused.
    ok(await send(alice, msg(b, "m1", "bob")));
    await b.knobs({ deny: [["alice", "bob", "message"]] });
    expect((await whoami(alice)).edges).toEqual(own.slice(0, -1));
    refused(await send(alice, msg(b, "m2", "bob")), "no_edge");
    expect(await count(b)).toBe(1);

    // bob has not acked what alice sent.
    const bob = await b.agent("bob");
    expect((await whoami(bob)).inbox).toEqual({ cursor: 0, waiting: 1 });
    for (const agent of [alice, bob, dave]) await agent.close();
  });

  // ---- Item 2: edges, reachability, implied edges ----

  test("2: a kind with no edge is refused with no_edge", async () => {
    const b = await driver().board();
    const dave = await b.agent("dave");
    const bob = await b.agent("bob");
    const carol = await b.agent("carol");
    // dave has no edges at all.
    refused(await send(dave, msg(b, "d1", "alice")), "no_edge");
    // bob may message alice but not assign her.
    refused(await send(bob, msg(b, "b1", "alice", { kind: "assign" })), "no_edge");
    // carol has no outgoing message edge.
    refused(await send(carol, msg(b, "c1", "alice")), "no_edge");
    // Card kinds need their @board edge too.
    refused(await send(dave, create(b, "d2", "D1")), "no_edge");
    expect(await count(b)).toBe(0);
    // Positive counterpart: an existing edge commits.
    ok(await send(bob, msg(b, "b2", "alice")));
    await dave.close();
    await bob.close();
    await carol.close();
  });

  test("2: reachability through other agents grants nothing", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    // alice -> bob and bob -> carol both hold for message ...
    ok(await send(alice, msg(b, "a1", "bob")));
    ok(await send(bob, msg(b, "b1", "carol")));
    const before = await count(b);
    // ... but alice -> carol has no message edge.
    refused(await send(alice, msg(b, "a2", "carol")), "no_edge");
    // alice's assign edge to carol does not grant message either.
    ok(await send(alice, msg(b, "a3", "carol", { kind: "assign" })));
    refused(await send(alice, msg(b, "a4", "carol")), "no_edge");
    expect(await count(b)).toBe(before + 1);
    await alice.close();
    await bob.close();
  });

  test("2: edges come from policy: a revoked edge refuses, a granted one allows", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const dave = await b.agent("dave");
    ok(await send(alice, msg(b, "a1", "bob")));
    await b.knobs({ deny: [["alice", "bob", "message"]], allow: [["dave", "alice", "message"]] });
    refused(await send(alice, msg(b, "a2", "bob")), "no_edge");
    ok(await send(dave, msg(b, "d1", "alice")));
    // The refused message_id was never stored, so it commits once the edge is back.
    await b.knobs({});
    ok(await send(alice, msg(b, "a2", "bob")));
    refused(await send(dave, msg(b, "d2", "alice")), "no_edge");
    await alice.close();
    await dave.close();
  });

  test("2: an assign edge implies the recipient's progress and result replies", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    // No (bob, alice, progress|result) edge exists; only (alice, bob, assign).
    ok(await send(alice, msg(b, "task", "bob", { kind: "assign", payload: { task: "x" } })));
    ok(await send(bob, msg(b, "p1", "alice", { kind: "progress", reply_to: "task", payload: { pct: 50 } })));
    ok(await send(bob, msg(b, "p2", "alice", { kind: "progress", reply_to: "task" })));
    ok(await send(bob, msg(b, "r1", "alice", { kind: "result", reply_to: "task", payload: { status: "completed" } })));
    await alice.close();
    await bob.close();
  });

  test("2: an assign edge implies the sender's cancel", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const carol = await b.agent("carol");
    ok(await send(alice, msg(b, "task", "carol", { kind: "assign" })));
    ok(await send(alice, msg(b, "stop", "carol", { kind: "cancel", payload: { target: "task" } })));
    // The recipient answers the cancel with the assign's terminal result.
    ok(await send(carol, msg(b, "done", "alice", { kind: "result", reply_to: "task", payload: { status: "canceled" } })));
    await alice.close();
    await carol.close();
  });

  test("2: implied edges hold even when the policy denies the reply and cancel rows", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    await b.knobs({
      deny: [
        ["bob", "alice", "progress"],
        ["bob", "alice", "result"],
        ["alice", "bob", "cancel"],
      ],
    });
    ok(await send(alice, msg(b, "t1", "bob", { kind: "assign" })));
    ok(await send(bob, msg(b, "p1", "alice", { kind: "progress", reply_to: "t1" })));
    ok(await send(alice, msg(b, "c1", "bob", { kind: "cancel", payload: { target: "t1" } })));
    ok(await send(bob, msg(b, "r1", "alice", { kind: "result", reply_to: "t1", payload: { status: "canceled" } })));
    await alice.close();
    await bob.close();
  });

  test("2: implied edges run one way only", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const dave = await b.agent("dave");
    ok(await send(alice, msg(b, "task", "bob", { kind: "assign" })));
    const before = await count(b);
    // No (bob, alice, assign): alice cannot reply progress/result to bob, and bob cannot cancel.
    refused(await send(alice, msg(b, "p1", "bob", { kind: "progress", reply_to: "task" })), "no_edge");
    refused(await send(alice, msg(b, "r1", "bob", { kind: "result", reply_to: "task", payload: { status: "completed" } })), "no_edge");
    refused(await send(bob, msg(b, "c1", "alice", { kind: "cancel", payload: { target: "task" } })), "no_edge");
    // An agent with no assign edge gets no implied edge: the edge check comes before reply rules.
    refused(await send(dave, msg(b, "r2", "alice", { kind: "result", reply_to: "task", payload: { status: "completed" } })), "no_edge");
    refused(await send(dave, msg(b, "c2", "bob", { kind: "cancel", payload: { target: "task" } })), "no_edge");
    expect(await count(b)).toBe(before);
    await alice.close();
    await bob.close();
    await dave.close();
  });

  // ---- Item 3: card.notify for owner, reviewer and handoff target ----

  test("3: naming another owner needs a card.notify edge", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const carol = await b.agent("carol");
    // carol has the card.create edge but no card.notify edge to alice.
    refused(await send(carol, create(b, "c1", "C1", { owner: "alice" })), "no_edge", { agent: "alice" });
    expect(await count(b)).toBe(0);
    // Naming herself needs no notify edge.
    ok(await send(carol, create(b, "c2", "C2", { owner: "carol" })));
    // alice has (alice, bob, card.notify).
    ok(await send(alice, create(b, "a1", "A1", { owner: "bob" })));
    await alice.close();
    await carol.close();
  });

  test("3: naming a reviewer needs a card.notify edge", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const carol = await b.agent("carol");
    refused(await send(carol, create(b, "c1", "C1", { reviewer: "bob" })), "no_edge", { agent: "bob" });
    // alice may notify carol but not dave: one unnamed edge refuses the whole create.
    refused(await send(alice, create(b, "a1", "A1", { owner: "bob", reviewer: "dave" })), "no_edge", { agent: "dave" });
    expect(await count(b)).toBe(0);
    ok(await send(alice, create(b, "a2", "A2", { reviewer: "carol" })));
    ok(await send(alice, create(b, "a3", "A3", { owner: "bob", reviewer: "carol" })));
    await alice.close();
    await carol.close();
  });

  test("3: a handoff target needs a card.notify edge", async () => {
    const b = await driver().board();
    const bob = await b.agent("bob");
    ok(await send(bob, create(b, "b1", "B1")));
    const handoff = (message_id: string, generation: number, to: string): Env => ({
      v: 1,
      board: b.board,
      message_id,
      recipient: "@board",
      kind: "card.handoff",
      card: { id: "B1", generation },
      payload: { to },
    });
    const before = await count(b);
    // bob has (bob, alice, card.notify) but none to carol.
    refused(await send(bob, handoff("h1", 1, "carol")), "no_edge", { agent: "carol" });
    expect(await count(b)).toBe(before);
    ok(await send(bob, handoff("h2", 1, "alice")));
    await bob.close();
  });

  test("3: the card.notify edge follows policy knobs", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const carol = await b.agent("carol");
    await b.knobs({ deny: [["alice", "bob", "card.notify"]], allow: [["carol", "alice", "card.notify"]] });
    refused(await send(alice, create(b, "a1", "A1", { owner: "bob" })), "no_edge", { agent: "bob" });
    ok(await send(carol, create(b, "c1", "C1", { owner: "alice" })));
    // A message edge is not a notify edge: alice may message bob, yet still cannot name him.
    ok(await send(alice, msg(b, "m1", "bob")));
    refused(await send(alice, create(b, "a2", "A2", { reviewer: "bob" })), "no_edge", { agent: "bob" });
    // The refused create stored nothing: the same message_id and card commit once allowed.
    await b.knobs({});
    ok(await send(alice, create(b, "a2", "A2", { reviewer: "bob" })));
    await alice.close();
    await carol.close();
  });
}
