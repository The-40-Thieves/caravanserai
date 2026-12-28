// A token accepted for one board acts on that board alone, whatever the call
// names: the adapters of tokens.ts on the Bun host's MCP, A2A and wake
// handlers. Two boards on one BoardHost, so a call for the other one would
// otherwise run. Needs the release wasm build.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { a2aHandler } from "@caravanserai/core/a2a";
import { BoardHost } from "@caravanserai/core/host";
import { mcpHandler } from "@caravanserai/core/mcp";
import { wakeHandler } from "@caravanserai/core/wake";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { authenticate, hashToken, jwtTokens, staticTokens, type TokenCheck } from "../src";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

type Out = Record<string, any>;
type Handler = (req: Request) => Promise<Response>;

const ISSUER = "https://issuer.test";
const locator = (board: string) => `https://a.test/boards/${board}`;
const call = (name: string, args: Out, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

function post(handle: Handler, token: string, body: unknown): Promise<Response> {
  return handle(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
  );
}

async function tool(handle: Handler, token: string, name: string, args: Out): Promise<Out> {
  const res = await post(handle, token, call(name, args));
  expect(res.status).toBe(200);
  return ((await res.json()) as Out).result.structuredContent;
}

describe.skipIf(!present)("a token accepted for one board", () => {
  let dir: string;
  let host: BoardHost;
  let a: string;
  let b: string;
  /** The check, and bob's token for board A only. */
  const checks: Record<string, { check: TokenCheck; token: string }> = {};
  let jwt: (aud: string | string[], extra?: Out) => Promise<string>;
  let jwks: { keys: Out[] };

  const message = (board: string, id: string) => ({ v: 1, board, message_id: id, recipient: "alice", kind: "message", payload: {} });
  /** How many writes a board has taken. */
  const writes = async (board: string) => ((await host.send("alice", { ...message(board, crypto.randomUUID()), recipient: "carol" })) as Out).ok.seq;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "caravanserai-boards-"));
    host = await BoardHost.start({
      dir,
      wasm: readFileSync(WASM),
      locator,
      policy: () => ({ now: () => Date.now(), edge: () => true, admit: () => undefined, approve: () => ({ approval: "allow" }) }),
    });
    a = (await host.create()).board;
    b = (await host.create()).board;
    for (const board of [a, b]) {
      expect(await host.send("alice", { ...message(board, "to-bob"), recipient: "bob" })).toHaveProperty("ok");
      for (const id of ["C1", "C2"]) {
        const create = { v: 1, board, message_id: `new-${id}`, recipient: "@board", kind: "card.create", card: { id }, payload: { title: id } };
        expect(await host.send("bob", create)).toHaveProperty("ok");
      }
    }
    checks.static = { check: staticTokens([{ agent: "bob", sha256: await hashToken("only-a"), boards: [a] }]), token: "only-a" };
    const pair = await generateKeyPair("ES256");
    jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k", alg: "ES256" }] };
    jwt = (aud, extra = {}) =>
      new SignJWT({ sub: "bob", ...extra }).setProtectedHeader({ alg: "ES256", kid: "k" }).setIssuer(ISSUER).setAudience(aud).setExpirationTime("5m").sign(pair.privateKey);
    checks.jwt = { check: jwtTokens({ issuer: ISSUER, jwks: jwks as never }), token: await jwt(locator(a)) };
  });

  afterAll(async () => {
    await host?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** Every tool, naming `board`. */
  const everyTool = (board: string, epoch: string): [string, Out][] => [
    ["send", { envelope: message(board, "obj") }],
    ["send", { envelope: JSON.stringify(message(board, "text")) }],
    ["inbox", { board }],
    ["ready", { board }],
    ["get_card", { board, card_id: "C1" }],
    ["list_cards", { board }],
    ["whoami", { board }],
    ["ack", { board, epoch, through: 1 }],
    ["claim", { board, message_id: "k", card_id: "C1", generation: 1 }],
    ["heartbeat", { board, message_id: "h", card_id: "C1", lease_epoch: 1 }],
    ["link", { board, message_id: "l", card_id: "C2", generation: 1, prerequisite: "C1" }],
    ["transition", { board, message_id: "t", card_id: "C1", generation: 2, lease_epoch: 1, to: "completed" }],
  ];
  const epochOf = async (board: string) => ((await host.inbox(board, "bob")) as Out).ok.epoch;

  for (const kind of ["static", "jwt"]) {
    test(`${kind}: every tool is refused with wrong_board on the other board and runs on its own`, async () => {
      const { check, token } = checks[kind]!;
      const handle = mcpHandler({ host, authenticate: authenticate(check, locator(a)) });
      const before = await writes(b);
      for (const [name, args] of everyTool(b, await epochOf(b))) {
        expect([name, await tool(handle, token, name, args)]).toMatchObject([name, { error: "wrong_board" }]);
      }
      expect(await writes(b)).toBe(before + 1);
      expect(((await host.inbox(b, "bob")) as Out).ok.items).toHaveLength(1);
      if (kind === "jwt") return; // The first run left these message ids on A.
      for (const [name, args] of everyTool(a, await epochOf(a))) {
        expect([name, await tool(handle, token, name, args)]).toEqual([name, expect.not.objectContaining({ error: expect.anything() })]);
      }
    });
  }

  test("each call of a batch is checked on its own", async () => {
    const { check, token } = checks.static!;
    const handle = mcpHandler({ host, authenticate: authenticate(check, locator(a)) });
    const res = await post(handle, token, [call("inbox", { board: a }, 1), call("inbox", { board: b }, 2), call("send", { envelope: JSON.stringify(message(b, "batch")) }, 3)]);
    const answers = ((await res.json()) as Out[]).sort((x, y) => x.id - y.id).map((r) => r.result.structuredContent);
    expect(answers).toMatchObject([{ epoch: expect.any(String) }, { error: "wrong_board" }, { error: "wrong_board" }]);
  });

  test("an envelope that names both boards commits to neither", async () => {
    const { check, token } = checks.static!;
    const handle = mcpHandler({ host, authenticate: authenticate(check, locator(a)) });
    const [beforeA, beforeB] = [await writes(a), await writes(b)];
    const rest = JSON.stringify({ ...message(a, "twice"), board: undefined }).slice(1);
    for (const [first, last] of [[a, b], [b, a]]) {
      const envelope = `{"board":"${first}","\\u0062oard":"${last}",${rest}`;
      expect(["wrong_board", "not_plain_json"]).toContain((await tool(handle, token, "send", { envelope })).error);
    }
    expect([await writes(a), await writes(b)]).toEqual([beforeA + 1, beforeB + 1]);
  });

  test("a wrapped adapter keeps the restriction", async () => {
    const { check, token } = checks.static!;
    const pinned = authenticate(check, locator(a));
    const handle = mcpHandler({ host, authenticate: (t) => pinned(t) });
    expect(await tool(handle, token, "inbox", { board: b })).toMatchObject({ error: "wrong_board" });
  });

  test("a JWT accepted by a fallback audience that is a board resource acts on that board", async () => {
    const handle = mcpHandler({ host, authenticate: authenticate(jwtTokens({ issuer: ISSUER, jwks: jwks as never, audience: [locator(a), "https://api.test"] })) });
    const only = await jwt(locator(a));
    expect(await tool(handle, only, "inbox", { board: a })).toHaveProperty("epoch");
    expect(await tool(handle, only, "inbox", { board: b })).toMatchObject({ error: "wrong_board" });
    // An audience that names no board leaves the token unrestricted, as configured.
    expect(await tool(handle, await jwt("https://api.test"), "inbox", { board: b })).toHaveProperty("epoch");
  });

  test("the board option pins the handler, and tells the token check which board it is", async () => {
    const check = staticTokens([
      { agent: "alice", sha256: await hashToken("any") },
      { agent: "bob", sha256: await hashToken("a"), boards: [a] },
    ]);
    const at = (board: string) => mcpHandler({ host, board, authenticate: (t: string, on: string) => authenticate(check, locator(on))(t) });
    expect(await tool(at(a), "any", "inbox", { board: a })).toHaveProperty("epoch");
    expect(await tool(at(a), "any", "inbox", { board: b })).toMatchObject({ error: "wrong_board" });
    expect(await tool(at(a), "any", "send", { envelope: JSON.stringify(message(b, "opt")) })).toMatchObject({ error: "wrong_board" });
    expect(await tool(at(a), "a", "inbox", { board: a })).toHaveProperty("epoch");
    expect((await post(at(b), "a", call("inbox", { board: b }))).status).toBe(401);
    // An adapter fixed to another board is refused too.
    const mixed = mcpHandler({ host, board: b, authenticate: authenticate(check, locator(a)) });
    expect((await post(mixed, "a", call("inbox", { board: b }))).status).toBe(401);
  });

  test("the A2A and wake handlers refuse a token accepted for another board", async () => {
    const { check, token } = checks.static!;
    for (const adapter of [authenticate(check, locator(a)), ((pinned) => (t: string) => pinned(t))(authenticate(check, locator(a)))]) {
      const a2a = a2aHandler({ host, locator, authenticate: adapter });
      const get = async (board: string) =>
        (await a2a(
          new Request(`http://localhost/boards/${board}/a2a`, {
            method: "POST",
            headers: { "a2a-version": "1.0", authorization: `Bearer ${token}` },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks" }),
          }),
        ))!.status;
      expect([await get(a), await get(b)]).toEqual([200, 401]);
      const wake = wakeHandler({ host, authenticate: adapter });
      const open = async (board: string) =>
        (await wake.fetch(new Request(`http://localhost/boards/${board}/partyline/wake/bob?v=1`, { headers: { authorization: `Bearer ${token}` } }), {} as never))!.status;
      expect([await open(a), await open(b)]).toEqual([426, 401]);
    }
  });
});

test("authenticate refuses a resource that is not a board resource", () => {
  const check = async () => "bob";
  for (const resource of ["https://a.test", "https://a.test/boards/nope", "not a url"]) expect(() => authenticate(check, resource)).toThrow(TypeError);
});
