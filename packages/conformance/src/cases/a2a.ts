// The outward A2A projection (spec section 13, THE-1930): a board's cards
// read as A2A tasks over the JSON-RPC binding, and its Agent Card. The
// projection is read-only, so every inbound call is refused. Agents write through the
// MCP tools as usual; only reads go through A2A here.

import { expect, test } from "bun:test";
import type { Agent, BoardHandle, Call, HostDriver, Out } from "../driver";
import { THROWING_TOKEN, token } from "../policy";

function ok(c: Call): Out {
  if (c.error) throw new Error(`expected a receipt, got ${JSON.stringify(c.out)}`);
  return c.out;
}

const create = (b: BoardHandle, id: string, extra: Record<string, unknown> = {}) => ({
  envelope: { v: 1, board: b.board, message_id: `create-${id}`, recipient: "@board", kind: "card.create", card: { id }, payload: { title: `title ${id}`, ...extra } },
});

let ids = 0;

/** One JSON-RPC call to the board's A2A endpoint. */
async function rpc(
  b: BoardHandle,
  auth: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
  version: string | null = "1.0",
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (auth !== undefined) headers.authorization = `Bearer ${auth}`;
  if (version !== null) headers["a2a-version"] = version;
  return fetch(b.a2a, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++ids, method, params }) });
}

/** The JSON-RPC body of an answered call. */
async function answer(r: Response): Promise<Out> {
  expect(r.status).toBe(200);
  const body = (await r.json()) as Out;
  expect(body.jsonrpc).toBe("2.0");
  return body;
}

const result = async (r: Response) => {
  const body = await answer(r);
  if (body.error) throw new Error(`expected a result, got ${JSON.stringify(body.error)}`);
  return body.result as Out;
};
const errorCode = async (r: Response) => ((await answer(r)).error as Out | undefined)?.code;

async function withAgents<T>(b: BoardHandle, names: ("alice" | "bob")[], run: (agents: Agent[]) => Promise<T>): Promise<T> {
  // Close every agent that opened, even when another failed to.
  const opened = await Promise.allSettled(names.map((n) => b.agent(n)));
  const agents = opened.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const failed = opened.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) {
    await Promise.all(agents.map((a) => a.close()));
    throw failed.reason;
  }
  try {
    return await run(agents);
  } finally {
    await Promise.all(agents.map((a) => a.close()));
  }
}

export default function (driver: () => HostDriver): void {
  test("a2a: the Agent Card is served without a token, and names the board's JSON-RPC endpoint", async () => {
    const b = await driver().board();
    const r = await fetch(b.agentCard);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    const card = (await r.json()) as Out;
    expect(card).toMatchObject({
      name: expect.any(String),
      description: expect.any(String),
      version: expect.any(String),
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: expect.any(Array),
      defaultOutputModes: expect.any(Array),
      securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
      // A2A 1.0 SecurityRequirement: an empty StringList of scopes is {} in proto3 JSON.
      securityRequirements: [{ schemes: { bearer: {} } }],
    });
    expect(card.skills.length).toBeGreaterThan(0);
    expect(card.supportedInterfaces).toHaveLength(1);
    const [iface] = card.supportedInterfaces;
    expect(iface).toMatchObject({ protocolBinding: "JSONRPC", protocolVersion: "1.0" });
    expect(iface.url).toBe(`${b.locator}/a2a`);
    expect((await fetch(b.agentCard, { method: "POST" })).status).toBe(405);
  });

  test("a2a: the endpoint takes the MCP endpoint's token check: 401 without or with a refused token, 503 when the check fails", async () => {
    const b = await driver().board();
    for (const auth of [undefined, "tok-nobody-knows", "tok-board", "tok-bad"]) {
      const r = await rpc(b, auth, "ListTasks");
      expect(r.status).toBe(401);
      expect(await r.json()).toMatchObject({ error: "unauthenticated" });
    }
    expect((await rpc(b, THROWING_TOKEN, "ListTasks")).status).toBe(503);
  });

  test("a2a: a card projects onto a Task, with its generation as the write precondition", async () => {
    const b = await driver().board();
    await withAgents(b, ["alice", "bob"], async ([alice, bob]) => {
      ok(await alice!.call("send", create(b, "T1", { reviewer: "carol" })));
      const before = await result(await rpc(b, token("alice"), "GetTask", { id: "T1" }));
      expect(before).toEqual({
        id: "T1",
        contextId: b.board,
        status: { state: "TASK_STATE_SUBMITTED" },
        metadata: { caravanserai: { board: b.board, generation: 1, title: "title T1", owner: "alice", lease_epoch: 0, reviewer: "carol" } },
      });
      // The generation a task carries is the one a write must name.
      const seen = await result(await rpc(b, token("bob"), "GetTask", { id: "T1" }));
      const claim = ok(
        await bob!.call("claim", { board: b.board, message_id: "claim-T1", card_id: "T1", generation: seen.metadata.caravanserai.generation }),
      );
      const after = await result(await rpc(b, token("alice"), "GetTask", { id: "T1" }));
      expect(after.status.state).toBe("TASK_STATE_WORKING");
      expect(after.metadata.caravanserai).toMatchObject({ generation: claim.card.generation, lease_epoch: claim.card.lease_epoch, holder: "bob" });
      // Into review: input-required, and the holder leaves the card.
      ok(
        await bob!.call("transition", {
          board: b.board,
          message_id: "review-T1",
          card_id: "T1",
          generation: claim.card.generation,
          lease_epoch: claim.card.lease_epoch,
          to: "input-required",
          awaiting: "review",
        }),
      );
      const review = await result(await rpc(b, token("carol"), "GetTask", { id: "T1" }));
      expect(review.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      expect(review.metadata.caravanserai.awaiting).toBe("review");
      expect(review.metadata.caravanserai.holder).toBeUndefined();
    });
  });

  test("a2a: an agent sees the cards the read tools show it, and an unseen task is not found", async () => {
    const b = await driver().board();
    await withAgents(b, ["alice", "bob"], async ([alice, bob]) => {
      ok(await alice!.call("send", create(b, "T1")));
      ok(await alice!.call("send", create(b, "T2", { reviewer: "carol" })));

      // bob is no party to T1 but has it in `ready`: ready's fields only.
      const ready = ok(await bob!.call("ready", { board: b.board })).cards as Out[];
      const bobs = await result(await rpc(b, token("bob"), "ListTasks"));
      // Same cards as `ready`, which sorts by id; ListTasks sorts by recency.
      expect(bobs.tasks.map((t: Out) => t.id)).toEqual(ready.map((c) => c.id).reverse());
      for (const t of bobs.tasks as Out[]) {
        const c = ready.find((r) => r.id === t.id)!;
        expect(t.metadata.caravanserai).toEqual({ board: b.board, generation: c.generation, title: c.title, owner: c.owner });
      }

      // carol reviews T2: not in her ready list, but she is its party.
      const carols = await result(await rpc(b, token("carol"), "ListTasks"));
      expect(carols.tasks.map((t: Out) => t.id)).toEqual(["T2", "T1"]);
      expect(carols.tasks[0].metadata.caravanserai.reviewer).toBe("carol");

      // dave has no edges and is on no card: nothing, and GetTask cannot tell
      // a card he may not see from one that does not exist.
      expect(await result(await rpc(b, token("dave"), "ListTasks"))).toEqual({ tasks: [], nextPageToken: "", pageSize: 50, totalSize: 0 });
      const hidden = (await answer(await rpc(b, token("dave"), "GetTask", { id: "T1" }))).error as Out;
      const missing = (await answer(await rpc(b, token("dave"), "GetTask", { id: "nope" }))).error as Out;
      expect(hidden.code).toBe(-32001);
      // Identical but for the id asked about, which the error data echoes.
      expect(JSON.parse(JSON.stringify(hidden).replaceAll('"T1"', '"ID"'))).toEqual(JSON.parse(JSON.stringify(missing).replaceAll('"nope"', '"ID"')));

      // Once bob claims T1 it leaves carol's ready list, and she cannot see it.
      ok(await bob!.call("claim", { board: b.board, message_id: "claim-T1", card_id: "T1", generation: 1 }));
      expect(await errorCode(await rpc(b, token("carol"), "GetTask", { id: "T1" }))).toBe(-32001);
      expect((await result(await rpc(b, token("bob"), "GetTask", { id: "T1" }))).metadata.caravanserai.holder).toBe("bob");
    });
  });

  test("a2a: ListTasks lists the most recently updated first, pages, and filters by state and context", async () => {
    const b = await driver().board();
    await withAgents(b, ["alice"], async ([alice]) => {
      for (const id of ["A", "B", "C"]) ok(await alice!.call("send", create(b, id)));
      ok(
        await alice!.call("transition", { board: b.board, message_id: "cancel-B", card_id: "B", generation: 1, to: "canceled" }),
      );
      // B changed last, and C was created after A (A2A 1.0 section 3.1.4).
      const first = await result(await rpc(b, token("alice"), "ListTasks", { pageSize: 2 }));
      expect(first.tasks.map((t: Out) => t.id)).toEqual(["B", "C"]);
      expect(first).toMatchObject({ pageSize: 2, totalSize: 3 });
      expect(first.nextPageToken).not.toBe("");
      const second = await result(await rpc(b, token("alice"), "ListTasks", { pageSize: 2, pageToken: first.nextPageToken }));
      expect(second.tasks.map((t: Out) => t.id)).toEqual(["A"]);
      expect(second.nextPageToken).toBe("");

      const canceled = await result(await rpc(b, token("alice"), "ListTasks", { status: "TASK_STATE_CANCELED" }));
      expect(canceled.tasks.map((t: Out) => t.id)).toEqual(["B"]);
      // No card is ever auth-required, and every task's context is its board.
      expect((await result(await rpc(b, token("alice"), "ListTasks", { status: "TASK_STATE_AUTH_REQUIRED" }))).tasks).toEqual([]);
      expect((await result(await rpc(b, token("alice"), "ListTasks", { contextId: "elsewhere" }))).tasks).toEqual([]);
      expect((await result(await rpc(b, token("alice"), "ListTasks", { contextId: b.board }))).totalSize).toBe(3);

      for (const params of [{ pageSize: 0 }, { pageSize: 101 }, { status: "TASK_STATE_RUNNING" }, { pageToken: "!" }, { historyLength: -1 }]) {
        expect(await errorCode(await rpc(b, token("alice"), "ListTasks", params))).toBe(-32602);
      }
    });
  });

  test("a2a: inbound calls are refused and write nothing; other versions and unknown methods are refused", async () => {
    const b = await driver().board();
    const send = {
      message: { messageId: "in-1", role: "ROLE_USER", parts: [{ text: "please do this" }] },
    };
    for (const method of ["SendMessage", "SendStreamingMessage", "CancelTask", "SubscribeToTask", "CreateTaskPushNotificationConfig"]) {
      const body = await answer(await rpc(b, token("alice"), method, method === "SendMessage" ? send : { id: "x" }));
      expect(body.error).toMatchObject({ code: -32004, data: [{ reason: "UNSUPPORTED_OPERATION" }] });
    }
    // Nothing reached the board: no receipt, no envelope.
    expect(await b.dump()).toEqual({ receipts: [], envelopes: [] });
    expect(await errorCode(await rpc(b, token("alice"), "message/send", send))).toBe(-32601);
    // No A2A-Version means 0.3, which this endpoint does not speak.
    expect(await errorCode(await rpc(b, token("alice"), "ListTasks", {}, null))).toBe(-32009);
    expect(await errorCode(await rpc(b, token("alice"), "ListTasks", {}, "0.3"))).toBe(-32009);
    const notJson = await fetch(b.a2a, {
      method: "POST",
      headers: { authorization: `Bearer ${token("alice")}`, "a2a-version": "1.0", "content-type": "application/json" },
      body: "{",
    });
    expect((await answer(notJson)).error.code).toBe(-32700);
  });

  test("a2a: a moved board answers its A2A endpoint and Agent Card with moved, before the token check", async () => {
    const b = await driver().board();
    await withAgents(b, ["alice"], async ([alice]) => {
      ok(await alice!.call("send", create(b, "T1")));
    });
    const moved = await b.move();
    for (const auth of [undefined, "tok-nobody-knows", token("alice")]) {
      const r = await rpc(b, auth, "GetTask", { id: "T1" });
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: "moved", message: `board ${b.board} has moved`, details: { home: moved.locator } });
    }
    const card = await fetch(b.agentCard);
    expect(card.status).toBe(409);
    expect(await card.json()).toMatchObject({ error: "moved", details: { home: moved.locator } });
    // The new home serves the card as a task.
    const task = await result(await rpc(moved, token("alice"), "GetTask", { id: "T1" }));
    expect(task).toMatchObject({ id: "T1", status: { state: "TASK_STATE_SUBMITTED" } });
    expect(((await (await fetch(moved.agentCard)).json()) as Out).supportedInterfaces[0].url).toBe(`${moved.locator}/a2a`);
  });
}
