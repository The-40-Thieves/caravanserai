// The Durable Object host end to end, in local workerd: the fixture Worker
// (test/fixture) under `wrangler dev`, driven over HTTP by the MCP SDK's own
// client and over WebSockets as a partyline client. Needs the release wasm
// build and Node (wrangler will not forward requests when run under Bun).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { verifyChain } from "@caravanserai/conformance/verify";
import { freePort, partyline, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

type Structured = Record<string, any>;

describe.skipIf(!present)("Durable Object host in workerd", () => {
  let wrangler: { child: ChildProcess; log: () => string };
  let base: URL;
  let board: string;

  beforeAll(async () => {
    const port = await freePort();
    wrangler = await startWrangler(port);
    base = new URL(`http://127.0.0.1:${port}/`);
    const created = await fetch(new URL("/test/boards", base), { method: "POST" });
    expect(created.status).toBe(200);
    board = ((await created.json()) as { board: string }).board;
  }, 150_000);

  afterAll(() => {
    wrangler?.child.kill();
  });

  const mcpUrl = (b = board) => new URL(`/boards/${b}/mcp`, base);
  const wakeUrl = (agent: string, query: string) =>
    `ws://${base.host}/boards/${board}/partyline/wake/${encodeURIComponent(agent)}?${query}`;

  async function client(token: string, b = board) {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(mcpUrl(b), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    // Listing first makes the client check every result against its outputSchema.
    await c.listTools();
    return {
      async call(name: string, args: Record<string, unknown>) {
        const r = await c.callTool({ name, arguments: args });
        return { error: r.isError === true, out: r.structuredContent as Structured, text: r.content };
      },
      close: () => c.close(),
    };
  }

  test("a host signer signs the receipts of the boards created with it", async () => {
    const res = await fetch(new URL("/test/signed", base), { method: "POST" });
    expect(res.status).toBe(200);
    const { key, sent } = (await res.json()) as { key: string; sent: { ok: { receipt: string } } };
    expect(key).toBe("ed25519:AOlcmcFTFRr5Dvz-x5EJLC46aqNloNVfdj4z_NMwsSY");
    const receipt = JSON.parse(sent.ok.receipt) as { key: string; sig: string };
    expect(receipt.key).toBe(key);
    const chain = await verifyChain([sent.ok.receipt], key);
    expect(chain).toEqual({ ok: true });
  });

  test("each board is its own protected resource, with RFC 9728 metadata", async () => {
    const meta = await fetch(new URL(`/.well-known/oauth-protected-resource/boards/${board}`, base));
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({
      resource: new URL(`/boards/${board}`, base).href.replace(/\/$/, ""),
      authorization_servers: ["https://issuer.test"],
    });
    const challenge = await fetch(mcpUrl(), { method: "POST" });
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toContain(`/.well-known/oauth-protected-resource/boards/${board}`);
  });

  test("tokens are refused: none, unknown, bound to another resource, or for a non-agent subject", async () => {
    const post = (token: string) =>
      fetch(mcpUrl(), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    // Every refusal carries the section 10 error object, including the ones
    // the OAuth resource server makes before the board's own token check.
    for (const token of ["nope", "tok-elsewhere"]) {
      const refused = await post(token);
      expect(refused.status).toBe(401);
      expect(refused.headers.get("www-authenticate")).toContain("Bearer");
      expect(await refused.json()).toMatchObject({ error: "unauthenticated" });
    }
    // `@board` is a board name, never an agent: refused at the token check.
    expect((await post("tok-board")).status).toBe(401);
    // A valid token whose identify throws: a server error, not a token refusal.
    expect((await post("tok-broken")).status).toBe(500);
    // Not a board id: nothing is routed at all.
    expect((await fetch(new URL("/boards/not-a-board/mcp", base), { method: "POST" })).status).toBe(404);
  });

  test("the eight tools over MCP: send, inbox, ack on the board object", async () => {
    const alice = await client("tok-alice");
    const bob = await client("tok-bob");
    const sent = await alice.call("send", {
      envelope: { v: 1, board, message_id: "m1", recipient: "bob", kind: "message", payload: { text: "hi" } },
    });
    expect(sent.error).toBe(false);
    // The result is the signed receipt.
    expect(sent.out).toMatchObject({ v: 1, board, sender: "alice", message_id: "m1", seq: expect.any(Number), sig: expect.any(String) });

    // A retry with the same message id returns the stored receipt.
    const again = await alice.call("send", {
      envelope: { v: 1, board, message_id: "m1", recipient: "bob", kind: "message", payload: { text: "hi" } },
    });
    expect(again.out).toEqual(sent.out);

    const inbox = await bob.call("inbox", { board });
    expect(inbox.out.items).toHaveLength(1);
    expect(inbox.out.items[0].envelope).toMatchObject({ sender: "alice", payload: { text: "hi" } });
    expect(JSON.parse((inbox.text as { text: string }[])[0]!.text)).toEqual(inbox.out);

    const acked = await bob.call("ack", { board, epoch: inbox.out.epoch, through: inbox.out.items[0].dseq });
    expect(acked.out).toEqual({ epoch: inbox.out.epoch, cursor: inbox.out.items[0].dseq });
    expect((await bob.call("inbox", { board })).out.items).toHaveLength(0);

    // The sender is the token's agent, never the envelope's claim.
    const spoof = await alice.call("send", {
      envelope: { v: 1, board, message_id: "spoof", sender: "bob", recipient: "bob", kind: "message", payload: {} },
    });
    expect(spoof).toMatchObject({ error: true, out: { error: "sender_mismatch" } });
    await alice.close();
    await bob.close();
  });

  test("a call naming another board is refused, never routed", async () => {
    const created = await fetch(new URL("/test/boards", base), { method: "POST" });
    const other = ((await created.json()) as { board: string }).board;
    const alice = await client("tok-alice");
    expect(await alice.call("inbox", { board: other })).toMatchObject({ error: true, out: { error: "wrong_board" } });
    const sent = await alice.call("send", {
      envelope: { v: 1, board: other, message_id: "x", recipient: "bob", kind: "message", payload: {} },
    });
    expect(sent).toMatchObject({ error: true, out: { error: "wrong_board" } });
    await alice.close();

    // A board that was never created refuses every call.
    const ghost = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const g = await client("tok-alice", ghost);
    expect(await g.call("inbox", { board: ghost })).toMatchObject({ error: true, out: { error: "wrong_board" } });
    await g.close();
  });

  test("partyline: Hello, live wake events, replay from a cursor, Reset for another epoch, heartbeat", async () => {
    const bob = partyline(wakeUrl("bob", "v=1&token=tok-bob"));
    await bob.until(() => bob.frames.length >= 1, "hello");
    const hello = bob.frames[0]!;
    expect(hello).toMatchObject({ t: "hello", v: 1, mode: "log" });
    const [epoch, head] = (hello.head as string).split(".").map(Number) as [number, number];

    const alice = await client("tok-alice");
    for (const id of ["w1", "w2"]) {
      expect(
        (await alice.call("send", { envelope: { v: 1, board, message_id: id, recipient: "bob", kind: "message", payload: {} } })).error,
      ).toBe(false);
    }
    await bob.until(() => bob.frames.length >= 3, "two events");
    expect(bob.frames[1]).toMatchObject({
      t: "event",
      seq: head + 1,
      event: { v: 1, board, recipient: "bob", kind: "message", dseq: expect.any(Number), seq: expect.any(Number) },
    });
    expect(bob.frames[2]).toMatchObject({ t: "event", seq: head + 2 });

    bob.ws.send("ping");
    await bob.until(() => bob.raw.includes("pong"), "pong");
    bob.close();

    // Reconnect from the first event's cursor: exactly the one after it.
    const back = partyline(wakeUrl("bob", `v=1&token=tok-bob&cursor=${epoch}.${head + 1}`));
    await back.until(() => back.frames.length >= 2, "replay");
    expect(back.frames.map((f) => f.t)).toEqual(["hello", "event"]);
    expect(back.frames[1]).toMatchObject({ seq: head + 2 });
    back.close();

    const reset = partyline(wakeUrl("bob", `v=1&token=tok-bob&cursor=${epoch === 1 ? 2 : epoch - 1}.1`));
    await reset.until(() => reset.frames.length >= 2, "reset");
    expect(reset.frames[1]).toEqual({ t: "reset", head: `${epoch}.${head + 2}` });
    reset.close();
    await alice.close();
  });

  test("partyline refusals: accepted, then closed with the protocol's code", async () => {
    expect(await partyline(wakeUrl("bob", "v=1")).closedWith()).toMatchObject({ code: 4401 });
    expect(await partyline(wakeUrl("bob", "v=1&token=nope")).closedWith()).toMatchObject({ code: 4401 });
    // An agent reads only its own channel.
    expect(await partyline(wakeUrl("bob", "v=1&token=tok-alice")).closedWith()).toMatchObject({ code: 4403 });
    expect(await partyline(wakeUrl("bob", "token=tok-bob")).closedWith()).toMatchObject({ code: 4400 });
    expect(await partyline(wakeUrl("bob", "v=2&token=tok-bob")).closedWith()).toMatchObject({ code: 4426 });
    expect(await partyline(wakeUrl("bob", "v=1&token=tok-bob&cursor=junk")).closedWith()).toMatchObject({ code: 4400 });
    expect(await partyline(wakeUrl("alice", "v=1&token=tok-broken")).closedWith()).toMatchObject({ code: 1011 });
    // The token also works in the Authorization header (native clients).
    const header = new WebSocket(wakeUrl("bob", "v=1"), { headers: { Authorization: "Bearer tok-bob" } } as unknown as string[]);
    const first = await new Promise<string>((resolve, reject) => {
      header.onmessage = (e) => resolve(String(e.data));
      header.onclose = (e) => reject(new Error(`closed ${e.code}`));
    });
    expect(JSON.parse(first)).toMatchObject({ t: "hello" });
    header.close(1000);
  });

  test("a lease expires on the Lifecycle job queue with no request to drive it", async () => {
    const alice = await client("tok-alice");
    const bob = await client("tok-bob");
    const owner = partyline(wakeUrl("alice", "v=1&token=tok-alice"));
    await owner.until(() => owner.frames.length >= 1, "hello");
    expect(
      (await alice.call("send", {
        envelope: { v: 1, board, message_id: "create-L", recipient: "@board", kind: "card.create", card: { id: "L" }, payload: { title: "L" } },
      })).error,
    ).toBe(false);
    const claim = await bob.call("claim", { board, message_id: "claim-L", card_id: "L", generation: 1, lease_ms: 1_000 });
    expect(claim.out.card).toMatchObject({ id: "L", lease_epoch: 1 });
    expect((await bob.call("ready", { board })).out.cards.map((c: Structured) => c.id)).not.toContain("L");

    // Nothing touches the board now: only the job's alarm can expire the lease.
    await owner.until(
      () => owner.frames.some((f) => f.t === "event" && f.event.kind === "card.expire" && f.event.card === "L"),
      "card.expire wake event",
      15_000,
    );
    expect((await bob.call("ready", { board })).out.cards.map((c: Structured) => c.id)).toContain("L");
    owner.close();
    await alice.close();
    await bob.close();
  }, 30_000);
});
