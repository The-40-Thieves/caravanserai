// The Durable Object host end to end, in local workerd: the fixture Worker
// (test/fixture) under `wrangler dev`, driven over HTTP by the MCP SDK's own
// client and over WebSockets as a partyline client. Needs the release wasm
// build and Node (wrangler will not forward requests when run under Bun).

import { discoverOAuthProtectedResourceMetadata, type OAuthClientProvider, selectResourceURL } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { createPrivateKey, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { checkResult } from "@caravanserai/conformance/schemas";
import { verifyChain } from "@caravanserai/conformance/verify";
import { createSealKey, openSeed, sealSeed, withMaxExport } from "@caravanserai/core/seal";
import { ulid } from "@caravanserai/core/ulid";
import { verifyAgentCard } from "@caravanserai/core/a2a";
import { mcpHandler } from "@caravanserai/core/mcp";
import type { ToolHost } from "@caravanserai/core/tools";
import { DOWN, HANGS, JWT_KEY, LISTED } from "./fixture/jwt";
import { configHome, doc, edge, inboxCall, P1, P2, tokenList, untilHeld, upgradeStatus, VERSIONS } from "./config-home";
import { freePort, partyline, rawPartyline, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

// Bun kills every child process when a test runs out of time, `wrangler dev`
// among them, and each test after it would then fail too: allow for a slow
// machine.
setDefaultTimeout(120_000);

type Structured = Record<string, any>;

/**
 * What `run` gives in a try that takes less than a second: after that long the
 * token of a request is checked again. Each try repeats the one before.
 */
async function quickly<T>(run: () => Promise<T>): Promise<T> {
  const took: number[] = [];
  // Give up well before the test runs out of time, also when `run` waits long.
  for (const end = performance.now() + 30_000; took.length < 5 && performance.now() < end; ) {
    const from = performance.now();
    const got = await run();
    const ms = performance.now() - from;
    if (ms < 1_000) return got;
    took.push(Math.round(ms));
  }
  throw new Error(`no try took less than a second: ${took.join(", ")} ms`);
}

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

  const mcpUrl = (b = board, prefix = "") => new URL(`${prefix}/boards/${b}/mcp`, base);
  const wakeUrl = (agent: string, query: string) =>
    `ws://${base.host}/boards/${board}/partyline/wake/${encodeURIComponent(agent)}?${query}`;

  async function client(token: string, b = board, prefix = "") {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(mcpUrl(b, prefix), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    // Listing first makes the client check every result against its outputSchema.
    await c.listTools();
    return {
      async call(name: string, args: Record<string, unknown>) {
        const r = await c.callTool({ name, arguments: args });
        checkResult(name, r.isError === true, r.structuredContent);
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

  /** A JWT of the fixture's issuer `iss` for `sub`, by default for the shared board's address. */
  const jwt = (iss: string, sub: string, aud: string | string[] = `https://a.home.test/boards/${board}`) => {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const iat = Math.floor(Date.now() / 1000);
    const signed = `${part({ alg: "EdDSA" })}.${part({ iss, sub, aud, iat, exp: iat + 300 })}`;
    return `${signed}.${sign(null, Buffer.from(signed), createPrivateKey({ key: JWT_KEY, format: "jwk" })).toString("base64url")}`;
  };
  /**
   * What the shared board's MCP endpoint, A2A endpoint and wake route of alice
   * answer to a token. The wake route is asked without an upgrade: 426 says
   * that the token is good.
   */
  const statuses = async (token: string) => {
    const authorization = `Bearer ${token}`;
    const post = (path: string, method: string) =>
      fetch(new URL(`/boards/${board}/${path}`, base), {
        method: "POST",
        headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream", "a2a-version": "1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
      });
    const wake = fetch(new URL(`/boards/${board}/partyline/wake/alice?v=1`, base), { headers: { authorization } });
    return (await Promise.all([post("mcp", "ping"), post("a2a", "ListTasks"), wake])).map((r) => r.status);
  };

  test("each board and its MCP endpoint are protected resources, with RFC 9728 metadata", async () => {
    const WELL_KNOWN = "/.well-known/oauth-protected-resource";
    const paths = [`/boards/${board}`, `/boards/${board}/mcp`];
    for (const path of paths) {
      const meta = await fetch(new URL(WELL_KNOWN + path, base));
      expect(meta.status).toBe(200);
      expect(await meta.json()).toEqual({
        // The configured origin, whatever hostname the request came to.
        resource: `https://a.home.test${path}`,
        authorization_servers: ["https://issuer.test"],
        bearer_methods_supported: ["header"],
        resource_name: `caravanserai board ${board}`,
      });
    }
    for (const path of ["", `${paths[0]}/a2a`, `${paths[0]}/mcp/`, `${paths[0]}/mcp/mcp`]) {
      expect([path, (await fetch(new URL(WELL_KNOWN + path, base))).status]).toEqual([path, 404]);
    }
    // A 401 names the document whose resource the client asked for.
    for (const init of [{}, { headers: { authorization: "Bearer nope" } }]) {
      const challenge = await fetch(mcpUrl(), { method: "POST", ...init });
      expect(challenge.status).toBe(401);
      expect(challenge.headers.get("www-authenticate")).toContain(`resource_metadata="https://a.home.test${WELL_KNOWN}${paths[1]}"`);
    }
  });

  test("the MCP SDK's client takes the metadata, and asks the issuer for the MCP endpoint's address", async () => {
    // Over the public address, which the fixture serves here.
    const fetched: string[] = [];
    const fetchFn = async (url: string | URL) => {
      fetched.push(String(url));
      return fetch(new URL(new URL(url).pathname, base));
    };
    const at = `https://a.home.test/boards/${board}/mcp`;
    const meta = await discoverOAuthProtectedResourceMetadata(at, {}, fetchFn);
    expect(fetched).toEqual([`https://a.home.test/.well-known/oauth-protected-resource/boards/${board}/mcp`]);
    expect(String(await selectResourceURL(at, {} as OAuthClientProvider, meta))).toBe(at);
  });

  test("a token for the MCP endpoint's address is good there only, and one for the board's everywhere", async () => {
    const at = `https://a.home.test/boards/${board}`;
    const other = `https://a.home.test/boards/${(await newBoard()).board}`;
    expect(await statuses("tok-mcp-only")).toEqual([200, 401, 401]);
    expect(await partyline(wakeUrl("alice", "v=1&token=tok-mcp-only")).closedWith()).toMatchObject({ code: 4401 });
    for (const [aud, expected] of [
      [`${at}/mcp`, [200, 401, 401]],
      [at, [200, 200, 426]],
      [[`${at}/mcp`, at], [200, 200, 426]],
      [`${other}/mcp`, [401, 401, 401]],
      [other, [401, 401, 401]],
      [`${at}/a2a`, [401, 401, 401]],
      ["https://a.home.test/mcp", [401, 401, 401]],
    ] as const) {
      expect([aud, await statuses(jwt(LISTED, "alice", aud as string | string[]))]).toEqual([aud, [...expected]]);
    }
    // The agent and the tools are the same with it.
    const alice = await client("tok-mcp-only");
    expect((await alice.call("whoami", { board })).out).toMatchObject({ agent: "alice", board });
    await alice.close();
  });

  test("the MCP route takes a body of 4 MiB, and refuses a larger one with 413", async () => {
    const LIMIT = 4 * 1024 * 1024;
    const headers = { authorization: "Bearer tok-alice", "content-type": "application/json", accept: "application/json, text/event-stream" };
    const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const taken = await fetch(mcpUrl(), { method: "POST", headers, body: ping.padEnd(LIMIT) });
    expect(taken.status).toBe(200);
    expect(await taken.text()).toContain('"result":{');
    // The answer comes from the declared length, before the body is read, so
    // only the head is sent: a client still sending may see a reset instead.
    const head = { ...headers, host: base.host, "content-length": LIMIT + 1 };
    const socket = connect(Number(base.port), base.hostname);
    const answer = new Promise<string>((resolve, reject) => {
      socket.on("data", (d) => resolve(d.toString().split("\r\n")[0]!));
      socket.on("error", reject);
    });
    socket.write(`POST ${mcpUrl().pathname} HTTP/1.1\r\n${Object.entries(head).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
    expect(await answer).toStartWith("HTTP/1.1 413 ");
    socket.destroy();
  });

  test("the MCP route refuses a page of another site with the status and body of the Bun host", async () => {
    const bun = mcpHandler({ host: {} as ToolHost, authenticate: () => "alice" });
    const list = (origin: string, token?: string): [string, RequestInit] => [
      mcpUrl().href,
      {
        method: "POST",
        headers: { origin, ...(token && { authorization: `Bearer ${token}` }), "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
    ];
    for (const [origin, status] of [["https://evil.example", 403], ["null", 403], ["http://localhost:3000", 200]] as const) {
      const here = await fetch(...list(origin, "tok-alice"));
      const there = await bun(new Request(...list(origin, "tok-alice")));
      expect([origin, here.status, there.status]).toEqual([origin, status, status]);
      if (status === 403) expect(await here.json()).toEqual(await there.json());
      else expect(await here.text()).toContain('"tools":[');
    }
    // At a workers.dev address a page of the Worker's own hostname passes too.
    const own = "boards.me.workers.dev";
    for (const [origin, status] of [[`https://${own}`, 200], ["https://other.me.workers.dev", 403]] as const) {
      const [url, init] = list(origin, "tok-alice");
      const res = await fetch(url, { ...init, headers: { ...init.headers, host: own, "x-test-host": own } });
      expect([origin, res.status, await res.text()]).toEqual([origin, status, expect.stringContaining(status === 200 ? '"tools":[' : "Invalid Origin")]);
    }
    // Both look at the Origin before the token.
    expect((await fetch(...list("https://evil.example"))).status).toBe(403);
    expect((await bun(new Request(...list("https://evil.example")))).status).toBe(403);
  });

  test("the MCP, A2A and wake routes decide alike for an Origin, before the token, and any Origin reads the Agent Card", async () => {
    const signed = (await newBoard("/s")).board;
    const OWN = "boards.me.workers.dev";
    /** The Worker, the hostname it is asked at, an Origin, and whether it passes. */
    const TABLE: [home: "" | "/s", at: string | undefined, origin: string | undefined, passes: boolean][] = [
      ["", undefined, undefined, true],
      ["", undefined, "http://localhost:3000", true],
      ["", undefined, "https://app.example", false],
      ["", undefined, "null", false],
      ["", undefined, "no url", false],
      ["", undefined, `https://${OWN}`, false],
      ["", OWN, undefined, true],
      ["", OWN, "http://localhost:3000", true],
      ["", OWN, `https://${OWN}`, true],
      ["", OWN, "https://other.me.workers.dev", false],
      ["/s", undefined, undefined, true],
      ["/s", undefined, "https://app.example:8443", true],
      ["/s", undefined, "moz-extension://4e1c0f5a", true],
      ["/s", undefined, "http://localhost:3000", false],
      ["/s", undefined, "https://other.example", false],
      ["/s", undefined, "null", false],
      ["/s", OWN, `https://${OWN}`, false],
    ];
    for (const [prefix, at, origin, passes] of TABLE) {
      const row = [prefix, at, origin];
      const path = `${prefix}/boards/${prefix === "" ? board : signed}`;
      const from = { ...(origin !== undefined && { origin }), ...(at !== undefined && { host: at, "x-test-host": at }) };
      const post = (route: string, method: string, token: Record<string, string>) =>
        fetch(new URL(`${path}/${route}`, base), {
          method: "POST",
          headers: { ...from, ...token, "content-type": "application/json", accept: "application/json, text/event-stream", "a2a-version": "1.0" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
        });
      const wake = `ws://${base.host}${path}/partyline/wake/alice?v=1`;
      // Without a token too, which only one that passes is asked for.
      for (const token of [{ authorization: "Bearer tok-alice" }, {}] as Record<string, string>[]) {
        const good = token.authorization !== undefined;
        const mcp = await post("mcp", "tools/list", token);
        const a2a = await post("a2a", "ListTasks", token);
        const plain = await fetch(new URL(`${path}/partyline/wake/alice?v=1`, base), { headers: { ...from, ...token } });
        const expected = !passes ? [403, 403, 403] : good ? [200, 200, 426] : [401, 401, 401];
        expect([...row, good, mcp.status, a2a.status, plain.status]).toEqual([...row, good, ...expected]);
        const stream = partyline(wake, undefined, { ...from, ...token });
        if (passes && good) {
          await stream.until(() => stream.frames.length > 0, "hello");
          stream.close();
          await Promise.all([mcp, a2a, plain].map((r) => r.text()));
          continue;
        }
        expect([...row, good, await stream.closedWith()]).toEqual([
          ...row,
          good,
          passes ? { code: 4401, reason: "token refused" } : { code: 4403, reason: "origin refused" },
        ]);
        if (passes) continue;
        const message = expect.stringMatching(/^Invalid Origin/);
        expect(await mcp.json()).toEqual({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
        for (const res of [a2a, plain]) expect(await res.json()).toEqual({ error: "invalid_origin", message });
      }
      const card = await fetch(new URL(`${path}/.well-known/agent-card.json`, base), { headers: from });
      expect([...row, card.status]).toEqual([...row, 200]);
      await card.text();
    }
  });

  test("a board has one resource and one home address, whatever hostname a request comes to", async () => {
    const b = (await newBoard()).board;
    const at = { "x-test-host": "other.example" };
    for (const path of [`/boards/${b}`, `/boards/${b}/mcp`]) {
      const meta = await fetch(new URL(`/.well-known/oauth-protected-resource${path}`, base), { headers: at });
      expect(await meta.json()).toMatchObject({ resource: `https://a.home.test${path}` });
    }
    const challenge = await fetch(mcpUrl(b), { method: "POST", headers: at });
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toContain(
      `resource_metadata="https://a.home.test/.well-known/oauth-protected-resource/boards/${b}/mcp"`,
    );
    const listed = await fetch(new URL(`/boards/${b}/a2a`, base), {
      method: "POST",
      headers: { ...at, authorization: "Bearer tok-alice", "a2a-version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks" }),
    });
    expect(await listed.json()).toMatchObject({ result: { tasks: [] } });
    const home = await fetch(new URL(`/boards/${b}/home`, base), { headers: at });
    expect(await home.json()).toMatchObject({ home: `https://a.home.test/boards/${b}` });
  });

  test("with no origin configured, only a local request is served, and it signs no home record", async () => {
    const { board: b, locator } = await newBoard();
    const at = (path: string, host: string) => fetch(new URL(`/c${path}`, base), { headers: { "x-test-host": host } });
    // Any other hostname is refused, before the board is reached.
    expect((await at(`/boards/${b}/home`, "other.example")).status).toBe(500);
    expect((await at(`/boards/${b}/.well-known/agent-card.json`, "other.example")).status).toBe(500);
    for (let waited = 0; !wrangler.log().includes("`origin` option") && waited < 30_000; waited += 50) await Bun.sleep(50);
    expect(wrangler.log()).toContain("`origin` option");
    // A local one gets the resource it asked for.
    for (const path of [`/boards/${b}`, `/boards/${b}/mcp`]) {
      const meta = await fetch(new URL(`/c/.well-known/oauth-protected-resource${path}`, base));
      expect(await meta.json()).toMatchObject({ resource: `${base.origin}${path}` });
    }
    const alice = await client("tok-alice", b, "/c");
    expect((await alice.call("inbox", { board: b })).error).toBe(false);
    await alice.close();
    // Its address is no home for the board, so nothing is signed for it,
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) expect((await at(`/boards/${b}/home`, host)).status).toBe(500);
    // and the Worker with an origin still signs the first record.
    expect(await (await fetch(new URL(`/boards/${b}/home`, base))).json()).toMatchObject({ home: locator });
    // A record already signed is served to anyone.
    expect(await (await at(`/boards/${b}/home`, "localhost")).json()).toMatchObject({ home: locator });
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

  test("the tools over MCP: send, inbox, ack on the board object", async () => {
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
    expect(await alice.call("inbox", { board: other })).toMatchObject({ error: true, out: { error: "wrong_board", details: { retry: "changed" } } });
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
    const start = Date.now();
    const claim = await bob.call("claim", { board, message_id: "claim-L", card_id: "L", generation: 1, lease_ms: 2_000 });
    expect(claim.out.card).toMatchObject({ id: "L", lease_epoch: 1 });
    const [ready, card] = [await bob.call("ready", { board }), await bob.call("get_card", { board, card_id: "L" })];
    // On a slow machine the lease may have passed before both answers came.
    if (Date.now() - start < 2_000) {
      expect(ready.out.cards.map((c: Structured) => c.id)).not.toContain("L");
      expect(card.out).toMatchObject({ id: "L", state: "working", holder: "bob", lease_epoch: 1 });
    }

    // Nothing touches the board now: only the job's alarm can expire the lease.
    await owner.until(
      () => owner.frames.some((f) => f.t === "event" && f.event.kind === "card.expire" && f.event.card === "L"),
      "card.expire wake event",
    );
    expect((await bob.call("ready", { board })).out.cards.map((c: Structured) => c.id)).toContain("L");
    owner.close();
    await alice.close();
    await bob.close();
  });
  // ---------- homes (section 12) ----------

  const newBoard = async (prefix = "") => {
    const r = await fetch(new URL(`${prefix}/test/boards`, base), { method: "POST" });
    expect(r.status).toBe(200);
    return (await r.json()) as { board: string; key: string; locator: string };
  };
  const hook = (b: string, what: string, body?: unknown, prefix = "") =>
    fetch(new URL(`${prefix}/test/boards/${b}/${what}`, base), { method: "POST", ...(body !== undefined && { body: JSON.stringify(body) }) });
  const homeB = (b: string) => `https://b.home.test/boards/${b}`;
  // Home B makes the key a board moving there is sealed to (F-11).
  const prepare = async (b: string) => ((await (await hook(b, "prepare", undefined, "/b")).json()) as { key: string }).key;

  test("admission limits: reads per agent and wake streams per agent (THE-2002)", async () => {
    const { board: b } = await newBoard();
    expect((await hook(b, "limits", { readsPerAgent: { perSecond: 0.001, burst: 1 }, wakeConnections: 1 })).status).toBe(204);
    const bob = await client("tok-bob", b);
    expect((await bob.call("inbox", { board: b })).error).toBe(false);
    expect(await bob.call("ready", { board: b })).toMatchObject({
      error: true,
      out: { error: "rate_limited", details: { limit: "reads_per_agent" } },
    });
    await bob.close();

    const url = `ws://${base.host}/boards/${b}/partyline/wake/bob?v=1&token=tok-bob`;
    const first = partyline(url);
    await first.until(() => first.frames.length > 0, "hello");
    expect(await partyline(url).closedWith()).toMatchObject({ code: 1013 });
    first.close();
  });

  test("admission limits: ack and A2A card reads spend the same reads as inbox", async () => {
    const { board: b } = await newBoard();
    const bob = await client("tok-bob", b);
    const inbox = await bob.call("inbox", { board: b });
    const ack = () => bob.call("ack", { board: b, epoch: inbox.out.epoch, through: 0 });
    const list = async () =>
      (await (
        await fetch(new URL(`/boards/${b}/a2a`, base), {
          method: "POST",
          headers: { authorization: "Bearer tok-bob", "a2a-version": "1.0" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks" }),
        })
      ).json()) as Structured;
    const oneRead = { readsPerAgent: { perSecond: 0.001, burst: 1 } };
    await hook(b, "limits", oneRead);
    expect((await ack()).error).toBe(false);
    expect(await ack()).toMatchObject({ error: true, out: { error: "rate_limited", details: { limit: "reads_per_agent" } } });
    expect(await list()).toMatchObject({ error: { code: expect.any(Number) } });
    await hook(b, "limits", oneRead);
    expect(await list()).toMatchObject({ result: { tasks: [] } });
    expect(await list()).toMatchObject({ error: { code: expect.any(Number) } });
    await bob.close();
  });

  test("a policy with no admission gets the hosted defaults, unless the deployment turned them off", async () => {
    const { defaults, off } = (await (await fetch(new URL("/test/defaults", base))).json()) as { defaults: number; off: number };
    expect(defaults).toBeGreaterThan(0);
    expect(off).toBe(0);
  });

  const storage = async (b: string, prefix = "") =>
    (await (await fetch(new URL(`${prefix}/test/boards/${b}/storage`, base))).json()) as { tables: string[]; instance: string };

  test("requests for a board that was never created store nothing", async () => {
    const b = ulid();
    const auth = { authorization: "Bearer tok-bob" };
    for (const path of ["home", ".well-known/agent-card.json", "mcp", "a2a"]) {
      await (await fetch(new URL(`/boards/${b}/${path}`, base))).text();
    }
    const c = await client("tok-bob", b);
    expect(await c.call("inbox", { board: b })).toMatchObject({ error: true, out: { error: "wrong_board" } });
    await c.close();
    await (await fetch(new URL(`/boards/${b}/a2a`, base), { method: "POST", headers: auth, body: "{}" })).text();
    expect(await partyline(`ws://${base.host}/boards/${b}/partyline/wake/bob?v=1&token=tok-bob`).closedWith()).toMatchObject({ code: 4403 });
    expect((await storage(b)).tables).toEqual([]);
    // The object still takes a board afterwards.
    await prepare(b);
    expect((await storage(b, "/b")).tables).toContain("_cv_host");
  });

  test("a wake stream closes with 4401 when its token expires, with leases still timed", async () => {
    const { board: b } = await newBoard();
    await hook(b, "limits", { wakeConnections: 1 });
    const url = (agent: string, token: string) => `ws://${base.host}/boards/${b}/partyline/wake/${agent}?v=1&token=${token}`;
    const alice = await client("tok-alice", b);
    const bob = await client("tok-bob", b);
    const lease = async (id: string, lease_ms: number) => {
      await alice.call("send", {
        envelope: { v: 1, board: b, message_id: `create-${id}`, recipient: "@board", kind: "card.create", card: { id }, payload: { title: id } },
      });
      expect((await bob.call("claim", { board: b, message_id: `claim-${id}`, card_id: id, generation: 1, lease_ms })).error).toBe(false);
    };
    const kept = partyline(url("alice", "tok-alice"));
    await kept.until(() => kept.frames.length > 0, "hello");
    const expired = (id: string) => kept.frames.some((f) => f.t === "event" && f.event.kind === "card.expire" && f.event.card === id);
    const exp = Math.ceil(Date.now() / 1_000) + 8;
    // One lease ends before the token does, one after: nothing but the alarm runs meanwhile.
    await lease("before", 1_000);
    const stream = rawPartyline(url("bob", `tok-bob~${exp}`));
    await stream.opened;
    await lease("after", 16_000);
    await kept.until(() => expired("before"), "the first lease to expire");
    expect(Date.now()).toBeLessThan(exp * 1_000);
    const closed = await stream.closed;
    expect(closed).toMatchObject({ code: 4401, reason: "token expired" });
    expect(closed.at).toBeGreaterThanOrEqual(exp * 1_000);
    expect(expired("after")).toBe(false);
    await kept.until(() => expired("after"), "the second lease to expire");
    // A stream whose token has no expiry stays, and the closed one freed its slot.
    expect(kept.closed()).toBeUndefined();
    const next = partyline(url("bob", "tok-bob"));
    await next.until(() => next.frames.length > 0, "hello");
    next.close();
    stream.end();
    kept.close();
    await alice.close();
    await bob.close();
  });

  test("a board too large to export is refused before anything commits", async () => {
    const { board: b, locator } = await newBoard();
    const to = await prepare(b);
    const alice = await client("tok-alice", b);
    const send = (id: string) => alice.call("send", { envelope: { v: 1, board: b, message_id: id, recipient: "bob", kind: "message", payload: {} } });
    expect((await send("m1")).error).toBe(false);
    expect((await hook(b, "pad", { bytes: 9_000_000 })).status).toBe(204);
    const refused = await hook(b, "move", { locator: homeB(b), to });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      during: "move",
      refused: { error: "export_too_large", message: expect.stringContaining("maxExportBytes"), details: { limit: 8 * 1024 * 1024 } },
    });
    // A new home that takes less than this one hands over sets the limit.
    const smaller = await hook(b, "move", { locator: homeB(b), to: withMaxExport(to.split(";")[0]!, 5_000_000) });
    expect(await smaller.json()).toMatchObject({ during: "move", refused: { error: "export_too_large", details: { limit: 5_000_000 } } });
    // Nothing moved: the board still takes writes and names this home.
    expect((await send("m2")).error).toBe(false);
    expect(await (await fetch(new URL(`/boards/${b}/home`, base))).json()).toMatchObject({ home: locator });
    // Small enough, it moves. Once moved it is always exported again, whatever its size.
    await hook(b, "pad", { bytes: 0 });
    expect((await hook(b, "move", { locator: homeB(b), to })).status).toBe(200);
    await hook(b, "pad", { bytes: 9_000_000 });
    const again = await hook(b, "move", { locator: homeB(b), to });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { export: string }).export.length).toBeGreaterThan(9_000_000);
    await alice.close().catch(() => {});
  });

  test("the home record needs no token, and an unknown board has none", async () => {
    const { board: b, key, locator } = await newBoard();
    expect(locator).toBe(`https://a.home.test/boards/${b}`);
    const res = await fetch(new URL(`/boards/${b}/home`, base));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ v: 1, board: b, key, home: locator, since: 1 });
    // The same record every time.
    expect(await (await fetch(new URL(`/boards/${b}/home`, base))).text()).toBe(text);
    // A board that was never created: 404, and nothing created.
    const ghost = await fetch(new URL("/boards/01ARZ3NDEKTSV4RRFFQ69G5FAV/home", base));
    expect(ghost.status).toBe(404);
    expect(await ghost.json()).toMatchObject({ error: "wrong_board" });
    expect((await fetch(new URL(`/boards/${b}/home`, base), { method: "POST" })).status).toBe(405);
  });

  test("after a move the old home answers 409 moved before any token check", async () => {
    const { board: b } = await newBoard();
    const alice = await client("tok-alice", b);
    const m1 = { envelope: { v: 1, board: b, message_id: "m1", recipient: "bob", kind: "message", payload: {} } };
    const sent = await alice.call("send", m1);
    expect(sent.error).toBe(false);
    // A move to this home's own locator is refused, and nothing moves.
    const to = await prepare(b);
    // It says how large an export the new home takes.
    expect(to).toMatch(/^x25519:[A-Za-z0-9_-]{43};max-export=8388608$/);
    // Repeated, the same key; asked twice at once, still one key.
    expect(await prepare(b)).toBe(to);
    const other = ulid();
    const [c1, c2] = await Promise.all([prepare(other), prepare(other)]);
    expect(c1).toMatch(/^x25519:/);
    expect(c2).toBe(c1);
    const self = await hook(b, "move", { locator: `https://a.home.test/boards/${b}`, to });
    expect(self.status).toBe(409);
    expect(await fetch(new URL(`/boards/${b}/home`, base)).then((r) => r.json())).toMatchObject({ home: `https://a.home.test/boards/${b}` });
    // Without the new home's key the seed has nothing to be sealed to: refused, nothing moves.
    const bare = await hook(b, "move", { locator: homeB(b) });
    expect(bare.status).toBe(409);
    expect(await bare.json()).toMatchObject({ during: "move", refused: { error: "bad_request", message: expect.stringContaining("prepareImport") } });
    expect(await fetch(new URL(`/boards/${b}/home`, base)).then((r) => r.json())).toMatchObject({ home: `https://a.home.test/boards/${b}` });
    // Well formed, but the zero point: the seal fails before the move commits.
    const zero = await hook(b, "move", { locator: homeB(b), to: `x25519:${"A".repeat(43)}` });
    expect(zero.status).toBe(409);
    expect(await zero.json()).toMatchObject({ during: "move", refused: { error: "bad_request" } });
    expect(await fetch(new URL(`/boards/${b}/home`, base)).then((r) => r.json())).toMatchObject({ home: `https://a.home.test/boards/${b}` });
    const moved = await hook(b, "move", { locator: homeB(b), to });
    expect(moved.status).toBe(200);
    const first = (await moved.json()) as { export: string; record: string; sealedSeed?: string };
    const { export: exported, sealedSeed } = first;
    // The seed leaves sealed, never in plaintext (F-11).
    expect(sealedSeed).toMatch(/^sealed-seed\.v1\./);
    expect(first).not.toHaveProperty("seed");
    // The old home warns that it still holds the seed, without printing it (F-11).
    const expected = `board ${b} has moved to ${homeB(b)}, but this object still holds its seed`;
    // The log reaches this process through wrangler's output: wait for it.
    for (let waited = 0; !wrangler.log().includes(expected) && waited < 30_000; waited += 50) await Bun.sleep(50);
    const warned = wrangler.log();
    expect(warned).toContain(expected);
    expect(warned).not.toContain(sealedSeed!);
    // An operator whose export went missing moves again to the same home:
    // nothing new commits, and the same export comes back.
    // Sealed this time to a key the test holds, so the seed can be opened
    // here and looked for in the log.
    const own = await createSealKey();
    const again = await hook(b, "move", { locator: homeB(b), to: own.publicKey });
    expect(again.status).toBe(200);
    const second = (await again.json()) as { export: string; record: string; sealedSeed: string };
    // The same export and record; the seal is made fresh each time.
    expect(second.export).toBe(first.export);
    expect(second.record).toBe(first.record);
    const seed = await openSeed(second.sealedSeed, own.secret, b, homeB(b));
    const log = wrangler.log();
    expect(log).not.toContain(Buffer.from(seed).toString("hex"));
    expect(log).not.toContain(Buffer.from(seed).toString("base64url"));
    // Another home is refused with moved, with or without a key to seal to.
    for (const body of [{ locator: `https://c.home.test/boards/${b}`, to }, { locator: `https://c.home.test/boards/${b}` }]) {
      const elsewhere = await hook(b, "move", body);
      expect(elsewhere.status).toBe(409);
      expect(await elsewhere.json()).toMatchObject({ during: "move", refused: { error: "moved", details: { home: homeB(b) } } });
    }
    // Two imports at once: one takes the board, the other is refused with exists.
    const imports = await Promise.all([1, 2].map(() => hook(b, "import", { export: exported, locator: homeB(b), sealedSeed }, "/b")));
    const statuses = imports.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect(await imports.find((r) => r.status === 409)!.json()).toMatchObject({ refused: { error: "exists" } });
    expect((await hook(b, "release")).status).toBe(204);

    const post = (headers: Record<string, string>) =>
      fetch(new URL(`/boards/${b}/mcp`, base), {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const tries: Record<string, string>[] = [{}, { Authorization: "Bearer nope" }, { Authorization: "Bearer tok-alice" }];
    for (const headers of tries) {
      const r = await post(headers);
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: "moved", message: `board ${b} has moved`, details: { home: homeB(b) } });
    }
    // A client connected before the move is refused too.
    await expect(alice.call("inbox", { board: b })).rejects.toThrow(/"moved"/);
    await alice.close().catch(() => {});
    // The wake channel is closed, not served.
    expect(await partyline(`ws://${base.host}/boards/${b}/partyline/wake/bob?v=1&token=tok-bob`).closedWith()).toMatchObject({ code: 4403 });
    // With its key gone, the old home still serves the record naming the new home.
    const record = JSON.parse(await (await fetch(new URL(`/boards/${b}/home`, base))).text());
    expect(record).toMatchObject({ home: homeB(b), since: 3 });
    // The new home signed its own record at import: the same home and since.
    expect(JSON.parse(await (await fetch(new URL(`/b/boards/${b}/home`, base))).text())).toMatchObject({ home: homeB(b), since: 3 });
    // With the key released the board cannot be exported again; a new
    // client at the old home is refused.
    const repeat = await hook(b, "move", { locator: homeB(b), to });
    expect(repeat.status).toBe(409);
    expect(await repeat.json()).toMatchObject({ during: "move", refused: { error: "key_released" } });
    await expect(client("tok-bob", b)).rejects.toThrow(/"moved"/);
    // The new home serves the board.
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`/b/boards/${b}/mcp`, base), { requestInit: { headers: { Authorization: "Bearer tok-bob" } } }));
    const inbox = await c.callTool({ name: "inbox", arguments: { board: b } });
    expect((inbox.structuredContent as Structured).items.map((d: Structured) => d.envelope.message_id)).toEqual(["m1"]);
    await c.close();
    // The pre-move envelope, retried at the new home: its original receipt.
    const a2 = await client("tok-alice", b, "/b");
    const retried = await a2.call("send", m1);
    expect(retried.error).toBe(false);
    expect(retried.out).toEqual(sent.out);
    await a2.close();
  });

  test("releaseKey refuses a board that has not moved, and the board keeps working", async () => {
    const { board: b } = await newBoard();
    const released = await hook(b, "release");
    expect(released.status).toBe(409);
    expect(await released.json()).toMatchObject({ during: "release", refused: { error: "not_moved" } });
    const alice = await client("tok-alice", b);
    expect((await alice.call("send", { envelope: { v: 1, board: b, message_id: "m1", recipient: "bob", kind: "message", payload: {} } })).error).toBe(false);
    await alice.close();
  });

  test("a refused import leaves no board behind", async () => {
    const { board: b } = await newBoard();
    const to = await prepare(b);
    const moved = (await (await hook(b, "move", { locator: homeB(b), to })).json()) as { export: string; sealedSeed: string };
    const absent = async () => {
      expect((await fetch(new URL(`/b/boards/${b}/home`, base))).status).toBe(404);
      // The fixture's dump answers 404 where no store exists.
      expect((await fetch(new URL(`/b/test/boards/${b}/dump`, base))).status).toBe(404);
    };
    // The move names another home: the seal, bound to the locator it was made for, does not open.
    const elsewhere = await hook(b, "import", { ...moved, locator: `https://c.home.test/boards/${b}` }, "/b");
    expect(elsewhere.status).toBe(409);
    expect(await elsewhere.json()).toMatchObject({ during: "import", refused: { error: "bad_request", message: expect.stringContaining("does not open") } });
    await absent();
    // A seal made for another board, or for another locator, does not open.
    const forOther = await sealSeed(new Uint8Array(32).fill(0x11), to, ulid(), homeB(b));
    const other = await hook(b, "import", { ...moved, locator: homeB(b), sealedSeed: forOther }, "/b");
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ during: "import", refused: { error: "bad_request", message: expect.stringContaining("does not open") } });
    await absent();
    // Another key, sealed properly: the chain does not verify.
    const wrong = await sealSeed(new Uint8Array(32).fill(0x11), to, b, homeB(b));
    const wrongSeed = await hook(b, "import", { ...moved, locator: homeB(b), sealedSeed: wrong }, "/b");
    expect(wrongSeed.status).toBe(409);
    expect(await wrongSeed.json()).toMatchObject({ during: "import", refused: { error: "bad_request", details: { check: 1 }, message: expect.stringContaining("key is not the board key") } });
    await absent();
    // A broken export.
    const broken = await hook(b, "import", { ...moved, locator: homeB(b), export: "{" }, "/b");
    expect(broken.status).toBe(409);
    expect(await broken.json()).toMatchObject({ during: "import", refused: { error: "not_plain_json" } });
    await absent();
    // Nothing left behind: the real import still succeeds.
    const ok = await hook(b, "import", { ...moved, locator: homeB(b) }, "/b");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ board: b, record: expect.any(String) });
    expect((await fetch(new URL(`/b/boards/${b}/home`, base))).status).toBe(200);
  });
  test("a new store is stamped with the core's schema version, and so is an imported one (THE-1935)", async () => {
    const { board: b } = await newBoard();
    const version = async (prefix = "") =>
      ((await (await fetch(new URL(`${prefix}/test/boards/${b}/schema`, base))).json()) as { version: string | null }).version;
    expect(await version()).toBe("3");
    const moved = (await (await hook(b, "move", { locator: homeB(b), to: await prepare(b) })).json()) as { export: string; sealedSeed: string };
    expect(await version("/b")).toBeNull();
    expect((await hook(b, "import", { ...moved, locator: homeB(b) }, "/b")).status).toBe(200);
    expect(await version("/b")).toBe("3");
  });

  test("a store a newer build stamped is refused untouched, naming both versions", async () => {
    // A fresh object name: no board was ever created on it.
    const b = ulid();
    const res = await hook(b, "newer", { version: "9" });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { error: string | null; tables: string[]; meta: [string, string][] };
    expect(out.error).toContain("store schema version 9 is newer than this build's 3");
    // No board table was created, and meta holds only the newer version.
    expect(out.tables).not.toContain("messages");
    expect(out.tables).not.toContain("receipts");
    expect(out.meta).toEqual([["schema_version", "9"]]);
    // The failed create left no key behind: the board is not hosted here.
    expect((await fetch(new URL(`/boards/${b}/home`, base))).status).toBe(404);
  });
  test("@opentelemetry/api runs in workerd: tool calls are SERVER spans with no caller data (THE-1935)", async () => {
    type Span = { name: string; kind?: number; attributes: Record<string, unknown> };
    const spansNow = async () => (await (await fetch(new URL("/test/spans", base))).json()) as Span[];
    // Only spans this call adds count: earlier tests leave theirs behind.
    const earlier = (await spansNow()).length;
    const alice = await client("tok-alice");
    const sent = await alice.call("send", {
      envelope: { v: 1, board, message_id: "otel-1", recipient: "bob", kind: "message", payload: { text: "span-payload" } },
    });
    expect(sent.error).toBe(false);
    await alice.close();
    const spans = (await spansNow()).slice(earlier);
    const tool = spans.find((s) => s.name === "caravanserai.send" && s.kind === 1);
    expect(tool?.attributes).toMatchObject({ "caravanserai.tool": "send", "caravanserai.board": board, "caravanserai.status": "ok" });
    const text = JSON.stringify(spans);
    for (const leak of ["tok-alice", "alice", "otel-1", "span-payload"]) expect(text).not.toContain(leak);
  });

  test("a JWT is refused by the revocation list, and gets 503 on every route when the list fails or hangs", async () => {
    expect(await statuses(jwt(LISTED, "alice"))).toEqual([200, 200, 426]);
    expect(await statuses(jwt(LISTED, "bob"))).toEqual([401, 401, 401]);
    expect(await Promise.all([statuses(jwt(DOWN, "alice")), statuses(jwt(HANGS, "alice"))])).toEqual([
      [503, 503, 503],
      [503, 503, 503],
    ]);
  });

  test("A2A: Agent Cards are unsigned at home A, signed with home B's card key, and unknown boards have none", async () => {
    const { board: a } = await newBoard();
    const unsigned = (await (await fetch(new URL(`/boards/${a}/.well-known/agent-card.json`, base))).json()) as Structured;
    expect(unsigned.signatures).toBeUndefined();
    expect(unsigned.supportedInterfaces[0].url).toBe(`https://a.home.test/boards/${a}/a2a`);

    const { board: b } = await newBoard("/b");
    const signed = (await (await fetch(new URL(`/b/boards/${b}/.well-known/agent-card.json`, base))).json()) as Structured;
    expect(signed.signatures).toHaveLength(1);
    const key = Uint8Array.from(Buffer.from("sqQU0o9F6wmkc01SiHf6oHCKK2761vzQdH9IKsmUWwE", "base64url"));
    expect(await verifyAgentCard(signed, key)).toBe(true);
    expect(JSON.parse(Buffer.from(signed.signatures[0].protected, "base64url").toString())).toEqual({ alg: "EdDSA", kid: "test-card-key", typ: "JOSE" });
    // Any changed member breaks the signature.
    expect(await verifyAgentCard({ ...signed, name: "someone else" }, key)).toBe(false);

    const ghost = await fetch(new URL("/boards/01ARZ3NDEKTSV4RRFFQ69G5FAV/.well-known/agent-card.json", base));
    expect(ghost.status).toBe(404);
    expect(await ghost.json()).toMatchObject({ error: "wrong_board" });
  });

  test("A2A: the endpoint is under the board's protected resource", async () => {
    // A board not hosted here is 404 before the token check, as on the Bun host.
    const ghost = await fetch(new URL("/boards/01ARZ3NDEKTSV4RRFFQ69G5FAV/a2a", base), { method: "POST", body: "{}" });
    expect(ghost.status).toBe(404);
    expect(await ghost.json()).toMatchObject({ error: "wrong_board" });
    const { board: b } = await newBoard();
    const challenge = await fetch(new URL(`/boards/${b}/a2a`, base), { method: "POST", body: "{}" });
    expect(challenge.status).toBe(401);
    // The board's own document: a token for the MCP endpoint would not do here.
    expect(challenge.headers.get("www-authenticate")).toContain(`/.well-known/oauth-protected-resource/boards/${b}"`);
    // A token for another resource is refused there too.
    const elsewhere = await fetch(new URL(`/boards/${b}/a2a`, base), {
      method: "POST",
      headers: { authorization: "Bearer tok-elsewhere", "a2a-version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks" }),
    });
    expect(elsewhere.status).toBe(401);
    const listed = await fetch(new URL(`/boards/${b}/a2a`, base), {
      method: "POST",
      headers: { authorization: "Bearer tok-alice", "a2a-version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks" }),
    });
    expect(await listed.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { tasks: [], nextPageToken: "", pageSize: 50, totalSize: 0 } });
  });

  // ---------- a token list and policies in a store (home /l) ----------

  test("boardObject refuses a wakeStreamMs or maxAgeMs out of range", async () => {
    const error = async (options: object) => ((await (await fetch(new URL("/test/options", base), { method: "POST", body: JSON.stringify(options) })).json()) as { error: string | null }).error;
    for (const wakeStreamMs of [999, 1.5, 86_400_001]) {
      expect(await error({ wakeStreamMs })).toBe("RangeError: wakeStreamMs must be null or a whole number from 1000 to 86400000");
    }
    for (const maxAgeMs of [-1, 3_600_001]) {
      expect(await error({ maxAgeMs })).toBe("RangeError: the policy source's maxAgeMs must be a whole number from 0 to 3600000");
    }
    for (const good of [{}, { wakeStreamMs: null }, { maxAgeMs: 0 }]) expect(await error(good)).toBeNull();
  });

  test("by default a wake stream lasts 10 minutes at most, also when its token has no expiry", async () => {
    const { board: b } = await newBoard();
    const sockets = async () => (await (await fetch(new URL(`/test/boards/${b}/sockets`, base))).json()) as { expiresAt?: number; until?: number }[];
    const open = async (token: string) => {
      const before = Date.now();
      const socket = partyline(`ws://${base.host}/boards/${b}/partyline/wake/bob?v=1&token=${token}`);
      await socket.until(() => socket.frames.length > 0, "hello");
      return { socket, before, after: Date.now() };
    };
    const plain = await open("tok-bob");
    const [first] = await sockets();
    expect(Object.keys(first!)).toEqual(["until"]);
    expect(first!.until! - 600_000).toBeWithin(plain.before, plain.after + 1);
    const exp = Math.ceil(Date.now() / 1_000) + 300;
    const expiring = await open(`tok-bob~${exp}`);
    const second = (await sockets()).find((a) => a.expiresAt !== undefined)!;
    expect(Object.keys(second).sort()).toEqual(["expiresAt", "until"]);
    expect(second.expiresAt).toBe(exp * 1_000);
    expect(second.until! - 600_000).toBeWithin(expiring.before, expiring.after + 1);
    plain.socket.close();
    expiring.socket.close();
  });

  test("a policy function that gives nothing makes no board, and its error does not speak of a source", async () => {
    const { error } = (await (await fetch(new URL("/test/nopolicy", base), { method: "POST" })).json()) as { error: string | null };
    expect(error).toContain("Error");
    expect(error).not.toContain("see onError");
  });

  // The `onError` of this home always throws: none of what follows may show it.
  const live = () => configHome(base, "/l");
  /** What a send that is taken answers: its receipt. */
  const SENT = { sender: "alice", sig: expect.any(String) };

  test("a token list in a store counts from the next request on", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    const ping = async (agent: string) => {
      const r = await home.post(b, "mcp", `tok-${agent}`, "ping");
      return [r.status, r.status === 200 ? undefined : await r.json()];
    };
    expect([await ping("alice"), await ping("bob")]).toEqual([[200, undefined], [200, undefined]]);
    await home.tokens("bob");
    expect(await ping("alice")).toEqual([401, { error: "unauthenticated", message: "token refused" }]);
    expect(await ping("bob")).toEqual([200, undefined]);
    await home.tokens("alice", "bob");
    expect(await ping("alice")).toEqual([200, undefined]);
  });

  test("a token list that cannot be read lets nobody in, on every route, and is reported", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    const statuses = (token: string) =>
      Promise.all([
        home.post(b, "mcp", token, "ping").then((r) => r.status),
        home.post(b, "a2a", token, "ListTasks").then((r) => r.status),
        upgradeStatus(home.wakeUrl(b, "alice", token)),
      ]);
    for (const list of ["!throw", "!hang", "{}", null]) {
      await home.config("tokens", list);
      const before = (await home.errors()).length;
      expect([list, await Promise.all([statuses("tok-alice"), statuses("tok-junk")])]).toEqual([list, [[503, 503, 503], [503, 503, 503]]]);
      const heard = (await home.errors()).slice(before);
      expect(heard.map((e) => e.during)).toEqual(Array(6).fill("token check"));
      if (list === "!throw") expect(heard[0]!.message).toBe("the store is down");
      if (list === "!hang") expect(heard[0]!.message).toBe("staticTokens: the function gave no list within 5 seconds");
    }
    // The answer says nothing of why.
    expect(await (await home.post(b, "mcp", "tok-alice", "ping")).text()).toBe("");
    await home.tokens("alice", "bob");
    expect(await statuses("tok-alice")).toEqual([200, 200, 101]);
  });

  test("on the MCP endpoint, a check that throws for the board's address does not hide a good token", async () => {
    const home = live();
    await home.tokens("unlisted");
    const { board: b } = await home.create(P1);
    const before = (await home.errors()).length;
    const heard = async () => (await home.errors()).slice(before).filter((e) => e.during === "token check");
    expect((await home.post(b, "mcp", "tok-unlisted", "ping")).status).toBe(200);
    // Also when the check is made again, since the body came late.
    const start = await home.reads();
    const late = await home.postHalf(b, "mcp", "tok-unlisted", "ping");
    expect((await late.finish(1_200)).status).toBe(200);
    expect((await home.reads()) - start).toBe(2);
    expect(await heard()).toEqual([]);
    // The A2A endpoint asks about the board's address only.
    expect((await home.post(b, "a2a", "tok-unlisted", "ListTasks")).status).toBe(503);
    expect(await heard()).toEqual([{ during: "token check", message: "the resource is not listed" }]);
    // A token that is good at neither address, with an error for one of them: no decision, reported once.
    await home.tokens("bob");
    expect((await home.post(b, "mcp", "tok-unlisted", "ping")).status).toBe(503);
    expect((await heard()).length).toBe(2);
    // An error for each: the first one counts.
    await home.config("tokens", "!throw");
    expect((await home.post(b, "mcp", "tok-unlisted", "ping")).status).toBe(503);
    expect((await heard()).slice(2)).toEqual([{ during: "token check", message: "the resource is not listed" }]);
    // A refusal for one address does not hide that the check failed for the other.
    expect((await home.post(b, "mcp", "tok-foreign", "ping")).status).toBe(503);
    expect((await heard()).length).toBe(4);
    await home.tokens("alice", "bob");
    expect((await home.post(b, "mcp", "tok-foreign", "ping")).status).toBe(401);
    expect((await heard()).length).toBe(4);
    // Nor does it hide that the issuer asks to wait, which says nothing of the token.
    const limited = await home.post(b, "mcp", "tok-limited", "ping");
    expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "7"]);
    // A check that asks to come later decides nothing, so its error counts before a refusal for the other address.
    await home.tokens("foreign");
    expect((await home.post(b, "mcp", "tok-foreign", "ping")).status).toBe(200);
    await home.config("tokens", "!busy");
    const later = await home.post(b, "mcp", "tok-foreign", "ping");
    expect([later.status, later.headers.get("retry-after")]).toEqual([429, "5"]);
    expect((await heard()).length).toBe(4);
  });

  const envelope = (b: string, message_id: string) => ({ v: 1, board: b, message_id, recipient: "bob", kind: "message", payload: {} });
  /** A call for each route that takes a body. */
  const CALLS = [
    ["mcp", "tools/call", (b: string) => ({ name: "send", arguments: { envelope: envelope(b, "late") } })],
    ["a2a", "ListTasks", () => ({})],
  ] as const;
  const inboxOf = async (home: ReturnType<typeof live>, b: string) =>
    ((await home.call(b, "tok-bob", "inbox", { board: b })).items as Structured[]).map((item) => item.envelope.message_id);

  for (const [route, method, params] of CALLS) {
    test(`a token removed while a body is on its way is refused when the body has come (${route})`, async () => {
      const home = live();
      await home.tokens("alice", "bob");
      const { board: b } = await home.create(P1);
      const late = await home.postHalf(b, route, "tok-alice", method, params(b));
      await home.tokens("bob");
      const answer = await late.finish(1_200);
      const refused = await home.post(b, route, "tok-alice", method, params(b));
      expect(answer.status).toBe(401);
      expect(await answer.json()).toEqual({ error: "unauthenticated", message: "token refused" });
      expect(answer.headers.get("www-authenticate")).toBe(refused.headers.get("www-authenticate"));
      expect(answer.headers.get("cache-control")).toBe(refused.headers.get("cache-control"));
      expect(await inboxOf(home, b)).toEqual([]);
    });

    test(`a token that is another agent's when the body has come is refused (${route})`, async () => {
      const home = live();
      await home.tokens("alice", "bob");
      const { board: b } = await home.create(doc([edge("alice", "bob"), edge("carol", "bob")]));
      const late = await home.postHalf(b, route, "tok-alice", method, params(b));
      const [alice, bob] = await tokenList("alice", "bob");
      await home.config("tokens", JSON.stringify([{ ...alice, agent: "carol" }, bob]));
      const answer = await late.finish(1_200);
      const refused = await home.post(b, route, "tok-nobody", method, params(b));
      expect([answer.status, await answer.json()]).toEqual([401, await refused.json()]);
      expect(answer.headers.get("www-authenticate")).toBe(refused.headers.get("www-authenticate"));
      expect(await inboxOf(home, b)).toEqual([]);
    });

    test(`a second token check that fails gives 503, and is reported (${route})`, async () => {
      const home = live();
      await home.tokens("alice", "bob");
      const { board: b } = await home.create(P1);
      const late = await home.postHalf(b, route, "tok-alice", method, params(b));
      await home.config("tokens", "!throw");
      const before = (await home.errors()).length;
      const answer = await late.finish(1_200);
      expect([answer.status, await answer.text()]).toEqual([503, ""]);
      expect((await home.errors()).slice(before)).toEqual([{ during: "token check", message: "the store is down" }]);
      await home.tokens("alice", "bob");
      expect(await inboxOf(home, b)).toEqual([]);
    });

    test(`a body that takes over a second has its token checked twice, and a quick one once (${route})`, async () => {
      const home = live();
      await home.tokens("alice", "bob");
      const { board: b } = await home.create(P1);
      const start = await home.reads();
      const late = await home.postHalf(b, route, "tok-alice", method, params(b));
      const answer = await late.finish(1_200);
      expect(answer.status).toBe(200);
      expect(await answer.text()).toContain(route === "mcp" ? "committed_at" : '"tasks":[]');
      expect((await home.reads()) - start).toBe(2);
      const quick = await quickly(async () => {
        const before = await home.reads();
        expect((await home.post(b, route, "tok-alice", method, params(b))).status).toBe(200);
        return (await home.reads()) - before;
      });
      expect(quick).toBe(1);
      expect(await inboxOf(home, b)).toEqual(route === "mcp" ? ["late"] : []);
    });

    test(`a body that is too large or malformed is answered as such (${route})`, async () => {
      const home = live();
      await home.tokens("alice", "bob");
      const { board: b } = await home.create(P1);
      // With no declared length, so the limit is found while reading.
      const chunk = new Uint8Array(1024 * 1024 + 1).fill(32);
      let left = 4;
      const large = new ReadableStream<Uint8Array>({ pull: (c) => (left-- > 0 ? c.enqueue(chunk) : c.close()) });
      const tooLarge = await home.postBody(b, route, "tok-alice", large);
      expect([tooLarge.status, await tooLarge.json()]).toEqual([
        413,
        route === "mcp"
          ? { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Payload Too Large: Request body must not exceed 4194304 bytes" } }
          : { error: "too_large", message: "the request body is over 4194304 bytes", details: { limit: 4194304 } },
      ]);
      for (const text of ["{", ""]) {
        const malformed = await home.postBody(b, route, "tok-alice", text);
        expect([malformed.status, await malformed.json()]).toMatchObject([route === "mcp" ? 400 : 200, { id: null, error: { code: -32700 } }]);
      }
    });
  }

  test("a body that breaks off makes no call, however much of it came", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    for (const ms of [0, 1_200]) {
      const text = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send", arguments: { envelope: envelope(b, "broken") } } });
      const before = await home.reads();
      const socket = connect(Number(base.port), base.hostname);
      const head = { host: base.host, authorization: "Bearer tok-alice", "content-type": "application/json", accept: "application/json, text/event-stream", "transfer-encoding": "chunked" };
      // The whole text, in a chunk after which no last one comes.
      socket.write(
        `POST /l/boards/${b}/mcp HTTP/1.1\r\n${Object.entries(head).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${text.length.toString(16)}\r\n${text}\r\n`,
      );
      for (let waited = 0; (await home.reads()) === before && waited < 30_000; waited += 20) await Bun.sleep(20);
      expect((await home.reads()) - before).toBe(1);
      await Bun.sleep(ms);
      socket.destroy();
      await Bun.sleep(500);
      expect(await inboxOf(home, b)).toEqual([]);
    }
  });

  test("a policy in a store counts for a board that is open, without a deploy", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    const { instance } = await home.storage(b);
    expect(await home.send(b, "m1")).toMatchObject(SENT);
    await home.policy(b, P2);
    await Bun.sleep(1_100);
    expect(await home.send(b, "m2")).toMatchObject({ error: "no_edge" });
    expect((await home.storage(b)).instance).toBe(instance);
    expect((await home.boardErrors(b)).errors).toEqual([]);
  });

  test("a board's policy and its failures are its own", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const [a, b] = [(await home.create(P1)).board, (await home.create(P1)).board];
    await home.policy(a, "not json");
    await Bun.sleep(1_100);
    expect(await home.send(a, "m1")).toMatchObject(SENT);
    expect(await home.send(b, "m1")).toMatchObject(SENT);
    expect((await home.boardErrors(a)).errors[0]).toMatchObject({ during: "policy refresh" });
    expect((await home.boardErrors(b)).errors).toEqual([]);
    await home.policy(a, P2);
    await Bun.sleep(1_100);
    expect(await home.send(a, "m2")).toMatchObject({ error: "no_edge" });
    expect(await home.send(b, "m2")).toMatchObject(SENT);

    // Limits too, and a new document hands out no fresh allowance.
    const limits = { writesPerSender: { perSecond: 0.001, burst: 1 } };
    await home.policy(a, doc([edge("alice", "bob")], limits));
    await Bun.sleep(1_100);
    const both = await Promise.all([home.send(a, "m3"), home.send(a, "m4")]);
    expect(both.map((r) => r.error ?? "sent").sort()).toEqual(["rate_limited", "sent"]);
    const ten = await Promise.all(Array.from({ length: 10 }, (_, i) => home.send(b, `ten-${i}`)));
    expect(ten.filter((r) => r.error !== undefined)).toEqual([]);
    await home.policy(a, doc([edge("alice", "bob"), edge("alice", "carol")], limits));
    await Bun.sleep(1_100);
    const { reads } = await home.boardErrors(a);
    expect(await home.send(a, "m5", "carol")).toMatchObject({ error: "rate_limited" });
    expect((await home.boardErrors(a)).reads).toBeGreaterThan(reads);
  });

  test("a document the object cannot store is in force all the same, and reported once", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    // Over what a row takes, all of it white space.
    await home.policy(b, P2 + " ".repeat(9_000_000));
    await Bun.sleep(1_100);
    for (const id of ["m1", "m2"]) {
      expect(await home.send(b, id)).toMatchObject({ error: "no_edge" });
      await Bun.sleep(1_100);
    }
    expect((await home.boardErrors(b)).errors.map((e) => e.during)).toEqual(["policy store"]);
  });

  test("a document the object could not store is stored later, also when its source is down by then", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    await home.full(b, true);
    await home.policy(b, P2);
    await Bun.sleep(1_100);
    expect(await home.send(b, "m1")).toMatchObject({ error: "no_edge" });
    expect(await home.keptPolicy(b)).toBe(P1);
    await home.full(b, false);
    await home.policy(b, "!throw");
    await Bun.sleep(1_100);
    expect(await home.send(b, "m2")).toMatchObject({ error: "no_edge" });
    expect(await home.keptPolicy(b)).toBe(P2);
    // The same document, refused again later, is a new failure.
    await home.policy(b, P1);
    await Bun.sleep(1_100);
    expect(await home.send(b, "m3")).toMatchObject(SENT);
    await home.full(b, true);
    await home.policy(b, P2);
    await Bun.sleep(1_100);
    expect(await home.send(b, "m4")).toMatchObject({ error: "no_edge" });
    // So is one after the document that is stored was in force again.
    await home.policy(b, P1);
    await Bun.sleep(1_100);
    expect(await home.send(b, "m5")).toMatchObject(SENT);
    await home.policy(b, P2);
    await Bun.sleep(1_100);
    expect(await home.send(b, "m6")).toMatchObject({ error: "no_edge" });
    expect((await home.boardErrors(b)).errors.map((e) => e.during)).toEqual(["policy store", "policy refresh", "policy store", "policy store"]);
  });

  test("a board with no policy document is not made, and one with a mistake is not quoted", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const b = ulid();
    for (const text of [null, '{"edges": "a secret plan"}']) {
      await home.policy(b, text);
      const refused = await home.tryCreate(b);
      expect(refused).toEqual({ error: `board ${b} has no policy in force; see onError` });
      expect((await home.storage(b)).tables).toEqual([]);
    }
    expect((await home.boardErrors(b)).errors.map((e) => e.during)).toEqual(["policy load", "policy load"]);
    expect((await home.boardErrors(b)).errors[0]!.message).toBe("the policy source gave no document");
    await home.policy(b, P1);
    expect(await home.tryCreate(b)).toMatchObject({ board: b });
    expect(await home.send(b, "m1")).toMatchObject(SENT);
    // Made twice at once, both while the policy is read: one is refused.
    const c = ulid();
    await home.policy(c, `!slow ${P1}`);
    const twice = await Promise.all([home.tryCreate(c), home.tryCreate(c)]);
    expect(twice.filter((r) => "key" in r)).toHaveLength(1);
    expect(twice.filter((r) => String(r.error).includes("already exists"))).toHaveLength(1);
  });

  test("an import needs a policy document too, and is refused with its key kept", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await newBoard();
    const locator = `https://l.home.test/boards/${b}`;
    const { key: to } = (await (await hook(b, "prepare", undefined, "/l")).json()) as { key: string };
    const moved = (await (await hook(b, "move", { locator, to })).json()) as { export: string; sealedSeed: string };
    const refused = await hook(b, "import", { ...moved, locator }, "/l");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ during: "import", refused: { host_error: `board ${b} has no policy in force; see onError` } });
    expect((await home.storage(b)).tables).toEqual(["_cv_host"]);
    // The key it is sealed to is still there: the same export goes in.
    expect(await (await hook(b, "prepare", undefined, "/l")).json()).toEqual({ key: to });
    await home.policy(b, P1);
    expect((await hook(b, "import", { ...moved, locator }, "/l")).status).toBe(200);
    expect(await home.send(b, "m1")).toMatchObject(SENT);
  });

  test("a board with a policy in a store moves away, and its policy stays behind", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    expect(await home.send(b, "m1")).toMatchObject(SENT);
    const to = await prepare(b);
    const first = await hook(b, "move", { locator: homeB(b), to }, "/l");
    expect(first.status).toBe(200);
    const moved = (await first.json()) as { export: string; sealedSeed: string };
    expect(moved.export).not.toContain("send:message");
    // Exported again, it reads its policy once more; a caller's request reads nothing.
    expect(((await (await hook(b, "move", { locator: homeB(b), to }, "/l")).json()) as { export: string }).export).toBe(moved.export);
    const { reads } = await home.boardErrors(b);
    await Bun.sleep(1_100);
    expect((await home.post(b, "mcp", "tok-alice", "ping")).status).toBe(409);
    expect(await (await fetch(new URL(`/l/boards/${b}/home`, base))).json()).toMatchObject({ home: homeB(b) });
    expect((await home.boardErrors(b)).reads).toBe(reads);
    expect((await hook(b, "import", { ...moved, locator: homeB(b) }, "/b")).status).toBe(200);
  });

  test("a request for an unknown board reads no policy, and those for one board share a read", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const ghost = ulid();
    await home.policy(ghost, P1);
    expect((await fetch(new URL(`/l/boards/${ghost}/home`, base))).status).toBe(404);
    expect(await home.call(ghost, "tok-alice", "inbox", { board: ghost })).toMatchObject({ error: "wrong_board" });
    expect((await home.boardErrors(ghost)).reads).toBe(0);
    const { board: b } = await home.create(P1);
    await Bun.sleep(1_100);
    const before = (await home.boardErrors(b)).reads;
    const start = Date.now();
    const homes = await Promise.all(Array.from({ length: 10 }, () => fetch(new URL(`/l/boards/${b}/home`, base))));
    expect(homes.map((r) => r.status)).toEqual(Array(10).fill(200));
    // What was read is in force for a second, so a slow machine reads it again.
    const again = Math.floor((Date.now() - start) / 1_000);
    expect((await home.boardErrors(b)).reads - before).toBeWithin(1, 3 + again);
  });

  test("a wake stream ends with 1012 at its longest life, and no event is lost", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    const start = Date.now();
    const stream = rawPartyline(home.wakeUrl(b, "bob"));
    await stream.opened;
    const cursor = stream.frames[0]!.head as string;
    const closed = await stream.closed;
    expect(closed).toMatchObject({ code: 1012, reason: "connect again" });
    expect(closed.at - start).toBeWithin(2_990, 30_000);
    stream.end();
    expect(await home.send(b, "while-away")).toMatchObject(SENT);
    const back = partyline(`${home.wakeUrl(b, "bob")}&cursor=${cursor}`);
    await back.until(() => back.frames.length >= 2, "the event");
    await Bun.sleep(300);
    expect(back.frames.map((f) => f.t)).toEqual(["hello", "event"]);
    back.close();
  });

  test("the wake stream of a removed token ends, and it opens no other", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    const stream = rawPartyline(home.wakeUrl(b, "bob"));
    await stream.opened;
    await home.tokens("alice");
    expect(await stream.closed).toMatchObject({ code: 1012, reason: "connect again" });
    expect(await home.send(b, "too-late")).toMatchObject(SENT);
    await Bun.sleep(300);
    expect(stream.frames.map((f) => f.t)).toEqual(["hello"]);
    stream.end();
    expect(await partyline(home.wakeUrl(b, "bob")).closedWith()).toMatchObject({ code: 4401, reason: "token refused" });
  });

  test("a policy read that hangs adds nothing to a stream's life, nor to its token's", async () => {
    const home = live();
    const { board: b } = await home.create(P1);
    await home.policy(b, "!hang");
    const [alice, bob] = await tokenList("alice", "bob");
    const streams = async () => {
      await Bun.sleep(1_100);
      // It ends while the read hangs.
      await home.config("tokens", JSON.stringify([alice, { ...bob!, expires_at: Date.now() + 4_500 }]));
      const start = Date.now();
      const [stream, expired] = [rawPartyline(home.wakeUrl(b, "alice")), rawPartyline(home.wakeUrl(b, "bob"))];
      const opened = stream.opened.then(() => Date.now());
      const closed = await Promise.all([stream.closed, expired.closed]);
      stream.end();
      expired.end();
      return { start, closed, lived: closed[0].at - (await opened), frames: [stream.frames.map((f) => f.t), expired.frames] };
    };
    let got = await streams();
    // A machine that stood still can ask after the token's end, or see the close late: once more, then.
    if (got.closed[1].reason === "token refused" || got.lived >= 2_500) got = await streams();
    const { start, closed, lived, frames } = got;
    expect(closed).toMatchObject([{ code: 1012, reason: "connect again" }, { code: 4401, reason: "token expired" }]);
    // 5 seconds for the read, and not another 3 after it: the stream opens only to close.
    for (const { at } of closed) expect(at - start).toBeGreaterThanOrEqual(4_900);
    expect(lived).toBeLessThan(2_500);
    expect(frames).toEqual([["hello"], []]);
    expect((await home.boardErrors(b)).errors[0]).toEqual({ during: "policy refresh", message: "the policy source gave no document within 5 seconds" });
  });

  test("a board that cannot open answers as such when onError throws", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const b = ulid();
    await home.policy(b, P1);
    await home.row(b, "seed", "not a seed");
    expect(await partyline(home.wakeUrl(b, "alice")).closedWith()).toMatchObject({ code: 1011, reason: "board unavailable" });
    const answer = await (await home.post(b, "mcp", "tok-alice", "tools/call", { name: "inbox", arguments: { board: b } })).text();
    expect(answer).toContain("the board is unavailable");
    expect(answer).not.toContain("seed");
    // Each call tried to open it, the wake after a startup that went through.
    expect((await home.boardErrors(b)).errors.map((e) => `${e.during}: ${e.message}`)).toEqual(Array(3).fill(`open: board ${b} has a malformed signing seed`));
  });

  test("a token that expires before the stream's longest life closes it with 4401", async () => {
    // The streams of this home last 25 seconds.
    const home = configHome(base, "/h");
    const { board: b } = await home.create(P1);
    const expires_at = Date.now() + 12_000;
    await home.config("tokens", JSON.stringify([{ ...(await tokenList("bob"))[0]!, expires_at }]));
    const stream = rawPartyline(home.wakeUrl(b, "bob"));
    await stream.opened;
    const closed = await stream.closed;
    expect(closed).toMatchObject({ code: 4401, reason: "token expired" });
    expect(closed.at - expires_at).toBeWithin(-10, 15_000);
    stream.end();
  });

  test("whoami and list_cards follow the policy in the store, a call that reads it included", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const cards = (...more: ReturnType<typeof edge>[]) =>
      doc([edge("alice", "bob"), edge("alice", "@board", "card.create"), edge("bob", "@board", "card.transition"), ...more]);
    const claim = edge("bob", "@board", "card.claim");
    const { board: b } = await home.create(cards(claim, edge("*", "carol")));
    const whoami = (agent: string) => home.call(b, `tok-${agent}`, "whoami", { board: b });
    const ids = async (args: object = {}) => {
      const page = await home.call(b, "tok-bob", "list_cards", { board: b, ...args });
      checkResult("list_cards", false, page);
      return page.cards.map((c: Structured) => c.id);
    };
    const rows = (...edges: [string, string][]) => edges.map(([action, resource]) => ({ action: `send:${action}`, resource }));

    const first = await whoami("bob");
    checkResult("whoami", false, first);
    expect(first).toEqual({ agent: "bob", board: b, inbox: { cursor: 0, waiting: 0 }, edges: rows(["card.claim", "@board"], ["card.transition", "@board"], ["message", "carol"]), complete: true });
    for (const id of ["held", "open"]) {
      expect(await home.call(b, "tok-alice", "send", { envelope: { v: 1, board: b, message_id: `create-${id}`, recipient: "@board", kind: "card.create", card: { id }, payload: { title: id } } })).toMatchObject(SENT);
    }
    expect(await home.call(b, "tok-bob", "claim", { board: b, message_id: "claim-held", card_id: "held", generation: 1 })).toMatchObject({ card: { id: "held" } });
    expect([await ids(), await ids({ role: "ready" }), await ids({ role: "holder" })]).toEqual([["held", "open"], ["open"], ["held"]]);

    // The claim edge goes. The call that waits for the slow read is judged by what it gave, not by what was in force when it came.
    await Bun.sleep(1_100);
    await home.policy(b, `!slow ${cards()}`);
    expect(await Promise.all([ids({ role: "ready" }), whoami("bob").then((w) => w.edges)])).toEqual([[], rows(["card.transition", "@board"])]);
    expect([await ids(), await ids({ role: "holder" })]).toEqual([["held"], ["held"]]);
    expect(await home.call(b, "tok-bob", "get_card", { board: b, card_id: "open" })).toMatchObject({ error: "unknown_card" });

    // A bad document and a store that is down change nothing, and the answer does not tell.
    const good = await whoami("bob");
    for (const bad of ["not json", doc([claim, edge("bob", "@nobody")]), "!throw", null]) {
      await home.policy(b, bad);
      await Bun.sleep(1_100);
      expect([await whoami("bob"), await ids({ role: "ready" })]).toEqual([good, []]);
    }
    expect(new Set((await home.boardErrors(b)).errors.map((e) => e.during))).toEqual(new Set(["policy refresh"]));

    // Both count against a read limit that comes with a new document.
    await home.policy(b, doc([claim], { readsPerAgent: { perSecond: 0.001, burst: 2 } }));
    await Bun.sleep(1_100);
    expect((await whoami("bob")).edges).toEqual(rows(["card.claim", "@board"]));
    expect(await ids({ role: "ready" })).toEqual(["open"]);
    expect(await whoami("bob")).toMatchObject({ error: "rate_limited" });
    expect(await home.call(b, "tok-bob", "list_cards", { board: b })).toMatchObject({ error: "rate_limited" });
    expect((await whoami("alice")).edges).toEqual([]);
  });

  test("whoami and list_cards of a board that is not there or has moved read no policy", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const ghost = ulid();
    await home.policy(ghost, P1);
    const { board: b } = await home.create(P1);
    expect((await hook(b, "move", { locator: homeB(b), to: await prepare(b) }, "/l")).status).toBe(200);
    const { reads } = await home.boardErrors(b);
    await Bun.sleep(1_100);
    for (const tool of ["whoami", "list_cards"]) {
      expect(await home.call(ghost, "tok-alice", tool, { board: ghost })).toMatchObject({ error: "wrong_board" });
      const moved = await home.post(b, "mcp", "tok-alice", "tools/call", { name: tool, arguments: { board: b } });
      expect([moved.status, await moved.json()]).toMatchObject([409, { error: "moved", details: { home: homeB(b) } }]);
    }
    expect([(await home.boardErrors(ghost)).reads, (await home.boardErrors(b)).reads]).toEqual([0, reads]);
  });

  test("each board can announce a server name of its own, and only to a caller with a token", async () => {
    const announced = async (b: string, prefix: string) => {
      const c = new Client({ name: "test", version: "1" });
      await c.connect(new StreamableHTTPClientTransport(mcpUrl(b, prefix), { requestInit: { headers: { Authorization: "Bearer tok-alice" } } }));
      const { tools } = await c.listTools();
      expect(tools.length).toBeGreaterThan(0);
      const server = c.getServerVersion();
      await c.close();
      return server;
    };
    const post = (b: string, prefix: string, token?: string) =>
      fetch(mcpUrl(b, prefix), {
        method: "POST",
        headers: { ...(token && { authorization: `Bearer ${token}` }), "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });

    // Home B names each board after its id; home A sets no name.
    const own = (b: string) => `b-${b.slice(-8).toLowerCase()}`;
    const { board: x } = await newBoard("/b");
    const { board: y } = await newBoard("/b");
    expect(await announced(x, "/b")).toEqual({ name: own(x), version: "1" });
    expect(await announced(y, "/b")).toEqual({ name: own(y), version: "1" });
    expect(own(x)).not.toBe(own(y));
    expect(await announced((await newBoard()).board, "")).toEqual({ name: "caravanserai", version: "1" });

    // Without a token nobody sees a name, whether or not the board exists.
    for (const b of [x, ulid()]) {
      const refused = await post(b, "/b");
      expect(refused.status).toBe(401);
      const body = await refused.text();
      expect(body).toBe('{"error":"unauthenticated","message":"token refused"}');
      expect(body + JSON.stringify([...refused.headers])).not.toContain(own(b));
    }
    const meta = await fetch(new URL(`/b/.well-known/oauth-protected-resource/boards/${x}`, base));
    expect(((await meta.json()) as Structured).resource_name).toBe(`caravanserai board ${x}`);

    // Home S's function throws: the board is served under the default name, the
    // failure is reported, and a refused caller does not reach the function.
    const { board: p } = await newBoard("/s");
    const { board: q } = await newBoard("/s");
    expect((await post(p, "/s")).status).toBe(401);
    expect((await post(p, "/s", "tok-board")).status).toBe(401);
    expect(await announced(q, "/s")).toEqual({ name: "caravanserai", version: "1" });
    const reported = () => wrangler.log().includes(`board ${q}: server name failed`) && wrangler.log().includes("no names today");
    for (let waited = 0; !reported() && waited < 30_000; waited += 50) await Bun.sleep(50);
    expect(wrangler.log()).toContain(`board ${q}: server name failed`);
    expect(wrangler.log()).toContain("no names today");
    expect(wrangler.log()).not.toContain(`board ${p}: server name failed`);
  });

  test("a name function is not asked while the token check fails, and when it throws the tools work", async () => {
    // The `name` function of this home throws, and so does its `onError`.
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    const during = async (since: number) => (await home.errors()).slice(since).map((e) => e.during);
    let since = (await home.errors()).length;
    await home.config("tokens", "!throw");
    expect((await home.post(b, "mcp", "tok-alice", "tools/list")).status).toBe(503);
    expect(await during(since)).toEqual(["token check"]);
    await home.tokens("bob");
    expect((await home.post(b, "mcp", "tok-alice", "tools/list")).status).toBe(401);
    expect(await during(since)).toEqual(["token check"]);
    since = (await home.errors()).length;
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(mcpUrl(b, "/l"), { requestInit: { headers: { Authorization: "Bearer tok-bob" } } }));
    expect(c.getServerVersion()).toEqual({ name: "caravanserai", version: "1" });
    await c.listTools();
    expect((await c.callTool({ name: "whoami", arguments: { board: b } })).structuredContent).toMatchObject({ agent: "bob", edges: [], complete: true });
    await c.close();
    const heard = (await home.errors()).slice(since);
    expect(heard.length).toBeGreaterThan(0);
    expect(new Set(heard.map((e) => `${e.during}: ${e.message}`))).toEqual(new Set(["server name: no names today"]));
  });

  // ---------- inbox calls that wait (section 11) ----------

  /** A board of home A, whose limits a test can set: tokens `tok-{agent}`, and `tok-{agent}~{seconds}` for one that expires. */
  const heldBoard = async (limits?: object) => {
    const { board: b } = await newBoard();
    if (limits) expect((await hook(b, "limits", limits)).status).toBe(204);
    expect((await hook(b, "knobs", { allow: [["alice", "carol", "message"]] })).status).toBe(204);
    const alice = await client("tok-alice", b);
    return {
      b,
      inbox: (args: object, version?: (typeof VERSIONS)[number], token = "tok-bob") => inboxCall(mcpUrl(b), b, token, args, version),
      untilHeld: (count?: number) => untilHeld(new URL(`/test/boards/${b}/sockets`, base), count),
      send: async (id: string, recipient = "bob") => {
        expect((await alice.call("send", { envelope: { v: 1, board: b, message_id: id, recipient, kind: "message", payload: {} } })).error).toBe(false);
      },
      close: () => alice.close(),
    };
  };
  /** The longest wait that a call may ask for. One that something else ends takes less. */
  const LONGEST = 50_000;
  const ids = (out: Structured | undefined) => out?.items.map((i: Structured) => i.envelope.message_id);

  for (const version of VERSIONS) {
    test(`an inbox call that waits ends with a delivery, or with its time (${version})`, async () => {
      const { b, inbox, untilHeld, send, close } = await heldBoard();
      const call = inbox({ wait_ms: LONGEST }, version);
      await untilHeld();
      // Another agent's delivery is not news for this one.
      await send("m0", "carol");
      await Bun.sleep(100);
      expect(call.done()).toBe(false);
      await send("m1");
      const { status, type, out, ms } = await call.answer;
      expect([status, ids(out)]).toEqual([200, ["m1"]]);
      expect(type).toContain(version === "2026-07-28" ? "application/json" : "text/event-stream");
      expect(ms).toBeLessThan(LONGEST);
      await untilHeld(0);
      // What is there already ends no wait, if the caller has seen it; and answers at once, if not.
      const seen = out!.items[0].dseq as number;
      const later = inbox({ wait_ms: LONGEST, seen }, version);
      await untilHeld();
      await send("m2");
      expect(ids((await later.answer).out)).toEqual(["m1", "m2"]);
      const now = await inbox({ wait_ms: LONGEST, seen }, version).answer;
      expect([ids(now.out), now.ms < LONGEST]).toEqual([["m1", "m2"], true]);
      // The page has no room for the second delivery, and says nothing of it: still no wait.
      const cut = await inbox({ wait_ms: LONGEST, seen, limit: 1 }, version).answer;
      expect([ids(cut.out), cut.ms < LONGEST]).toEqual([["m1"], true]);
      // Nothing comes: an ordinary page, and no socket is left.
      const over = await inbox({ wait_ms: 300, seen: seen + 1 }, version).answer;
      expect(ids(over.out)).toEqual(["m1", "m2"]);
      expect(over.ms).toBeGreaterThanOrEqual(300);
      await untilHeld(0);
      expect(b).toBe(over.out!.items[0].envelope.board);
      await close();
    });

    test(`a held call gives no page to a token that is no longer its agent's (${version})`, async () => {
      const home = live();
      await home.tokens("alice", "bob");
      const { board: b } = await home.create(P1);
      const REFUSED = { error: "unauthenticated", message: "token refused after the wait: send the same call again", details: { retry: "same" } };
      /** Change the token list while a call waits, then send: the call ends then. */
      const during = async (message: string, change: () => Promise<void>) => {
        const call = home.inbox(b, "tok-bob", { wait_ms: LONGEST, seen: 1_000 }, version);
        await home.untilHeld(b);
        await change();
        await home.send(b, message);
        const answer = await call.answer;
        expect(answer.status).toBe(200);
        expect(answer.ms).toBeLessThan(LONGEST);
        expect(answer.text).not.toContain(message);
        return answer;
      };
      expect((await during("removed", () => home.tokens("alice"))).out).toMatchObject(REFUSED);
      expect((await home.post(b, "mcp", "tok-bob", "ping")).status).toBe(401);

      await home.tokens("alice", "bob");
      const [alice, bob] = await tokenList("alice", "bob");
      expect((await during("carols", () => home.config("tokens", JSON.stringify([alice, { ...bob, agent: "carol" }])))).out).toMatchObject(REFUSED);

      // A check that cannot decide: the call fails, and is not refused. A
      // failure is reported once, and an OAuthError of the check's own is not.
      for (const [value, reported] of [["!throw", [{ during: "token check", message: "the store is down" }]], ["!busy", []]] as const) {
        await home.tokens("alice", "bob");
        const call = home.inbox(b, "tok-bob", { wait_ms: LONGEST, seen: 1_000 }, version);
        await home.untilHeld(b);
        const before = (await home.errors()).length;
        await home.config("tokens", value);
        await home.reset(b);
        const failed = await call.answer;
        expect(failed.out).toBeUndefined();
        expect(failed.ms).toBeLessThan(LONGEST);
        expect(failed.text).toContain("the board is unavailable");
        expect(failed.text).not.toMatch(/removed|carols|store is down|slow_down|later/);
        expect((await home.errors()).slice(before)).toEqual([...reported]);
      }
      expect((await home.post(b, "mcp", "tok-bob", "ping")).status).toBe(429);
    });

    test(`a token that expires ends its held call on time, with no page (${version})`, async () => {
      const { inbox, untilHeld, send, close } = await heldBoard();
      await send("m1");
      // Time enough for a slow machine to let the call in. That the answer
      // comes no sooner than the expiry shows that the call was held.
      const expiry = Math.ceil(Date.now() / 1_000) + 8;
      const call = inbox({ wait_ms: LONGEST, seen: 1_000 }, version, `tok-bob~${expiry}`);
      const { status, text, out, ms } = await call.answer;
      expect(Date.now()).toBeGreaterThanOrEqual(expiry * 1_000);
      expect(ms).toBeLessThan(LONGEST);
      expect([status, out]).toMatchObject([200, { error: "unauthenticated" }]);
      expect(text).not.toContain("m1");
      await untilHeld(0);
      await close();
    });
  }

  test("a held call of a token for the MCP endpoint only has it checked for that address again", async () => {
    // Each throws for the board's address, `tok-foreign` with a refusal of its own.
    for (const [token, gone] of [["unlisted", undefined], ["foreign", { error: "unauthenticated" }]] as const) {
      const home = live();
      const [alice, mine] = await tokenList("alice", token);
      const good = JSON.stringify([alice, { ...mine, agent: "bob" }]);
      await home.config("tokens", good);
      const { board: b } = await home.create(P1);
      const held = async (message: string, list: string) => {
        const call = home.inbox(b, `tok-${token}`, { wait_ms: LONGEST, seen: 1_000 });
        await home.untilHeld(b);
        await home.config("tokens", list);
        await home.send(b, message);
        const answer = await call.answer;
        expect(answer.ms).toBeLessThan(LONGEST);
        return answer;
      };
      expect(ids((await held("m1", good)).out)).toEqual(["m1"]);
      const { text, out } = await held("m2", JSON.stringify([alice]));
      expect(text).not.toContain("m2");
      // An error for one address leaves it open whether the token is bad: the call fails, and is not refused.
      if (gone) expect(out).toMatchObject(gone);
      else expect([out, text]).toEqual([undefined, expect.stringContaining("the board is unavailable")]);
      // Nor does a check that asks to come later refuse the token.
      await home.config("tokens", good);
      const call = home.inbox(b, `tok-${token}`, { wait_ms: LONGEST, seen: 1_000 });
      await home.untilHeld(b);
      await home.config("tokens", "!busy");
      await home.reset(b);
      const failed = await call.answer;
      expect([failed.out, failed.text]).toEqual([undefined, expect.stringContaining("the board is unavailable")]);
    }
  });

  test("a held call has its token checked twice, and one that is answered at once a single time", async () => {
    const home = live();
    await home.tokens("alice", "bob");
    const { board: b } = await home.create(P1);
    const reads = (args: object) =>
      quickly(async () => {
        const before = await home.reads();
        expect((await home.inbox(b, "tok-bob", args).answer).out).toMatchObject({ items: expect.any(Array) });
        return (await home.reads()) - before;
      });
    expect([await reads({}), await reads({ seen: 3 }), await reads({ wait_ms: 0 }), await reads({ wait_ms: 100 })]).toEqual([1, 1, 1, 2]);
    await home.send(b, "m1");
    expect(await reads({ wait_ms: LONGEST })).toBe(1);
  });

  test("the token check after a wait gets the same request as the first one, but for the body", async () => {
    const home = live();
    await home.tokens("bob");
    const { board: b } = await home.create(P1);
    for (const version of VERSIONS) {
      expect((await home.inbox(b, "tok-bob", { wait_ms: 100 }, version).answer).out).toMatchObject({ items: [] });
      const [first, second] = await home.checks();
      expect(first).toMatchObject({ method: "POST", headers: { authorization: "Bearer tok-bob", "mcp-protocol-version": version } });
      expect(Object.keys(first!.cf ?? {})).not.toEqual([]);
      expect(second).toEqual(first!);
    }
  });

  test("a call that waits reads the inbox twice, and both count", async () => {
    const { inbox, close } = await heldBoard({ readsPerAgent: { perSecond: 0.001, burst: 3 } });
    expect((await inbox({ wait_ms: 100 }).answer).out).toMatchObject({ items: [] });
    expect((await inbox({ wait_ms: 100 }).answer).out).toMatchObject({ error: "rate_limited", details: { limit: "reads_per_agent" } });
    // The first read is refused: no wait.
    const refused = await inbox({ wait_ms: LONGEST }).answer;
    expect(refused.out).toMatchObject({ error: "rate_limited" });
    expect(refused.ms).toBeLessThan(LONGEST);
    await close();
  });

  test("past the limit an agent's oldest held call ends with an ordinary page", async () => {
    const { inbox, untilHeld, send, close } = await heldBoard({ heldCalls: 2 });
    const other = inbox({ wait_ms: 45_000 }, undefined, "tok-carol");
    await untilHeld(1);
    // The oldest is the one that would have ended last.
    const first = inbox({ wait_ms: LONGEST });
    await untilHeld(2);
    const second = inbox({ wait_ms: 45_000 });
    await untilHeld(3);
    const third = inbox({ wait_ms: 45_000 });
    expect((await first.answer).out).toMatchObject({ items: [], cursor: 0 });
    await untilHeld(3);
    expect([other, second, third].map((c) => c.done())).toEqual([false, false, false]);
    const fourth = inbox({ wait_ms: 45_000 });
    expect((await second.answer).out).toMatchObject({ items: [] });
    await untilHeld(3);
    await send("m1");
    expect((await Promise.all([third.answer, fourth.answer])).map((a) => ids(a.out))).toEqual([["m1"], ["m1"]]);
    expect(other.done()).toBe(false);
    await send("m2", "carol");
    expect(ids((await other.answer).out)).toEqual(["m2"]);
    await close();
  });

  test("held calls and wake streams have limits of their own, and neither ends the other", async () => {
    const { b, inbox, untilHeld, send, close } = await heldBoard({ heldCalls: 3, wakeConnections: 1 });
    const calls = [1, 2, 3].map(() => inbox({ wait_ms: LONGEST }));
    await untilHeld(3);
    const url = `ws://${base.host}/boards/${b}/partyline/wake/bob?v=1&token=tok-bob`;
    const stream = partyline(url);
    await stream.until(() => stream.frames.length > 0, "hello");
    expect(await partyline(url).closedWith()).toMatchObject({ code: 1013 });
    // One more call ends a call, and not the stream.
    calls.push(inbox({ wait_ms: LONGEST }));
    expect((await Promise.race(calls.map((c) => c.answer))).out).toMatchObject({ items: [] });
    await untilHeld(3);
    await send("m1");
    expect((await Promise.all(calls.map((c) => c.answer))).map((a) => ids(a.out).length).sort()).toEqual([0, 1, 1, 1]);
    await stream.until(() => stream.frames.length > 1, "the event");
    await send("m2");
    await stream.until(() => stream.frames.length > 2, "the next event");
    expect(stream.closed()).toBeUndefined();
    stream.close();
    await close();
  });

  test("a client cannot ask the board object for a held call itself", async () => {
    const { b, close } = await heldBoard();
    const forged = JSON.stringify({ agent: "alice", ms: 25_000 });
    const ws = new WebSocket(`ws://${base.host}/boards/${b}/partyline/wake/bob?v=1&token=tok-bob`, { headers: { "x-caravanserai-hold": forged } } as unknown as string[]);
    const hello = await new Promise<string>((resolve) => (ws.onmessage = (e) => resolve(String(e.data))));
    expect(JSON.parse(hello)).toMatchObject({ t: "hello" });
    const sockets = await (await fetch(new URL(`/test/boards/${b}/sockets`, base))).json();
    expect(sockets).toEqual([{ until: expect.any(Number) }]);
    ws.close(1000);
    await close();
  });

  test("a lease that ends by itself ends the wait of the card's owner", async () => {
    const { b, inbox, untilHeld, close } = await heldBoard();
    const [alice, bob] = [await client("tok-alice", b), await client("tok-bob", b)];
    await alice.call("send", { envelope: { v: 1, board: b, message_id: "c", recipient: "@board", kind: "card.create", card: { id: "L" }, payload: { title: "L" } } });
    expect((await bob.call("claim", { board: b, message_id: "claim", card_id: "L", generation: 1, lease_ms: 10_000 })).error).toBe(false);
    const owner = inbox({ wait_ms: LONGEST, seen: (await alice.call("inbox", { board: b })).out.items.at(-1)?.dseq ?? 0 }, undefined, "tok-alice");
    await untilHeld();
    const { out, ms } = await owner.answer;
    expect(out!.items.at(-1).envelope).toMatchObject({ kind: "card.expire", card: { id: "L" } });
    expect(ms).toBeLessThan(LONGEST);
    await Promise.all([alice.close(), bob.close(), close()]);
  });

  test("a held call ends when its board moves, and when its object is reset", async () => {
    const { b, inbox, untilHeld, close } = await heldBoard();
    const reset = VERSIONS.map((version) => inbox({ wait_ms: LONGEST }, version));
    await untilHeld(2);
    expect((await hook(b, "reset")).status).toBe(204);
    for (const { out, ms } of await Promise.all(reset.map((c) => c.answer))) {
      expect(out).toMatchObject({ items: [], cursor: 0 });
      expect(ms).toBeLessThan(LONGEST);
    }
    const moved = inbox({ wait_ms: LONGEST });
    await untilHeld();
    expect((await hook(b, "move", { locator: homeB(b), to: await prepare(b) })).status).toBe(200);
    const { out, ms } = await moved.answer;
    expect(out).toMatchObject({ error: "moved", details: { home: homeB(b) } });
    expect(ms).toBeLessThan(LONGEST);
    await close();
  });
});
