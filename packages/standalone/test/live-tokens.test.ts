// A static token list, or a revocation list for JWTs, replaced while it is in
// use: the check alone, the warning of a policy that relied on the list, and a
// Bun host whose MCP, A2A and wake handlers share one list. The host part needs
// the release wasm build.

import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { a2aHandler } from "@caravanserai/core/a2a";
import { BoardHost } from "@caravanserai/core/host";
import { mcpHandler } from "@caravanserai/core/mcp";
import { wakeHandler } from "@caravanserai/core/wake";
import {
  authenticate,
  boardRestricted,
  hashJwt,
  hashToken,
  type JwtTokensOptions,
  jwtTokens,
  liveRevocations,
  liveTokens,
  loadRevocations,
  loadTokens,
  type Revocation,
  type StaticToken,
  standalonePolicy,
  type TokenCheck,
  type Verified,
} from "../src";

const BOARD_A = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const BOARD_B = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
const resource = (board: string) => `https://board.test/boards/${board}`;

const entry = async (agent: string, token: string, more: Partial<StaticToken> = {}): Promise<StaticToken> => ({ agent, sha256: await hashToken(token), ...more });
const full = async (check: TokenCheck, token: string, board?: string) => (await check(token, board && resource(board))) as Verified | undefined;

/** An issuer of JWTs with a key of its own, and a check of them over a revocation list. */
async function newIssuer(issuer = "https://issuer.test") {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), alg: "ES256" }] };
  return {
    check: (revocations: NonNullable<JwtTokensOptions["revocations"]>, more: Partial<JwtTokensOptions> = {}) => jwtTokens({ issuer, jwks, revocations, ...more }),
    /** A JWT of `sub` for `board`, issued `age` seconds ago. */
    sign: (sub: string, board: string, age = 0, claims: JWTPayload = {}) =>
      new SignJWT({ sub, aud: resource(board), ...claims })
        .setProtectedHeader({ alg: "ES256" })
        .setIssuer(issuer)
        .setIssuedAt(Math.floor(Date.now() / 1000) - age)
        .setExpirationTime(claims.exp ?? "5m")
        .sign(privateKey),
  };
}

describe("liveTokens", () => {
  test("a replaced list is in force at once, whole", async () => {
    const tokens = liveTokens([await entry("alice", "ta"), await entry("bob", "tb")]);
    const { check, replace } = tokens;
    expect(await full(check, "ta")).toMatchObject({ agent: "alice" });
    replace([await entry("carol", "tb"), await entry("dave", "td")]);
    expect(await full(check, "ta")).toBeUndefined();
    expect(await full(check, "tb")).toMatchObject({ agent: "carol" });
    expect(await full(check, "td")).toMatchObject({ agent: "dave" });
  });

  test("a bad list throws and changes nothing", async () => {
    const said: string[] = [];
    const tokens = liveTokens([await entry("alice", "ta")], { warn: (m) => said.push(m) });
    const standing = (await full(tokens.check, "ta"))!.standing!;
    let told = 0;
    standing.onChange(() => told++);
    const good = await entry("bob", "tb");
    const bad: unknown[] = [
      undefined,
      "[]",
      Promise.resolve([]),
      [good, { ...good }],
      [good, { ...good, sha256: "FAKE-raw-token" }],
      [good, { agent: "carol", sha256: "1".repeat(64), board: [BOARD_A] }],
      [good, { agent: "carol", sha256: "1".repeat(64), expires_at: 1 }],
    ];
    for (const list of bad) expect(() => tokens.replace(list as StaticToken[])).toThrow(TypeError);
    expect(() => tokens.replace(loadTokens("[{"))).toThrow(SyntaxError);
    expect(await full(tokens.check, "ta")).toMatchObject({ agent: "alice" });
    expect(await full(tokens.check, "tb")).toBeUndefined();
    expect([told, said]).toEqual([0, []]);
  });

  test("an empty list locks everyone out, and a later one lets them in again", async () => {
    const list = [await entry("alice", "ta")];
    const tokens = liveTokens(list);
    tokens.replace([]);
    expect(await full(tokens.check, "ta")).toBeUndefined();
    tokens.replace(list);
    expect(await full(tokens.check, "ta")).toMatchObject({ agent: "alice" });
  });

  test("a list replaced while a token is being hashed decides on that token", async () => {
    const tokens = liveTokens([await entry("alice", "ta")]);
    const asked = tokens.check("ta");
    tokens.replace([]);
    expect(await asked).toBeUndefined();
  });

  test("the list is a copy: changing the array later changes nothing", async () => {
    const list = [await entry("alice", "ta")];
    const tokens = liveTokens([]);
    tokens.replace(list);
    list[0]!.agent = "mallory";
    expect(await full(tokens.check, "ta")).toMatchObject({ agent: "alice" });
  });

  test("standing: what the list says now of a token it accepted before", async () => {
    const at = Date.now() + 60_000;
    const first = [await entry("alice", "ta", { boards: [BOARD_A, BOARD_B] })];
    const tokens = liveTokens(first);
    const onA = (await full(tokens.check, "ta", BOARD_A))!.standing!;
    const onB = (await authenticate(tokens.check, resource(BOARD_B))("ta"))!.standing!;
    const seen: unknown[] = [];
    const stop = onA.onChange(() => seen.push(onA.current()?.agent));
    expect(onA.current()).toEqual({ agent: "alice" });

    // Another entry comes and goes.
    tokens.replace([await entry("bob", "tb"), ...first]);
    expect([onA.current(), onB.current()]).toEqual([{ agent: "alice" }, { agent: "alice" }]);
    // One board less.
    tokens.replace([await entry("alice", "ta", { boards: [BOARD_A] })]);
    expect([onA.current(), onB.current()]).toEqual([{ agent: "alice" }, undefined]);
    // An expiry, to come and past.
    tokens.replace([await entry("alice", "ta", { expires_at: at })]);
    expect(onA.current()).toEqual({ agent: "alice", expiresAt: at / 1000 });
    tokens.replace([await entry("alice", "ta", { expires_at: Date.now() - 1 })]);
    expect(onA.current()).toBeUndefined();
    // Another agent, whatever its rights.
    tokens.replace([await entry("bob", "ta")]);
    expect(onA.current()).toBeUndefined();
    tokens.replace([]);
    expect(onA.current()).toBeUndefined();
    expect(seen).toEqual(["alice", "alice", "alice", undefined, undefined, undefined]);
    stop();
    tokens.replace(first);
    expect(seen).toHaveLength(6);
    expect(onA.current()).toEqual({ agent: "alice" });
  });

  test("standing holds no token", async () => {
    const tokens = liveTokens([await entry("alice", "FAKE-raw-token")]);
    const answer = (await full(tokens.check, "FAKE-raw-token"))!;
    expect(Bun.inspect(answer, { depth: 10 })).not.toContain("FAKE-raw-token");
  });

  test("a listener that throws costs neither the swap nor the other listeners", async () => {
    const said: string[] = [];
    const tokens = liveTokens([await entry("alice", "ta")], {
      warn: (m) => {
        said.push(m);
        throw new Error("no sink");
      },
    });
    const standing = (await full(tokens.check, "ta"))!.standing!;
    let told = 0;
    standing.onChange(() => {
      throw new Error("FAKE-secret");
    });
    standing.onChange(() => told++);
    tokens.replace([]);
    expect(told).toBe(1);
    expect(said).toEqual(["liveTokens: a listener given to onChange threw, so what it guards may still be open. The new list is in force."]);
  });
});

describe("liveRevocations", () => {
  test("a replaced list is in force at once, whole", async () => {
    const { check, sign } = await newIssuer();
    const revoked = liveRevocations([]);
    const ask = check(revoked.list);
    const [a, b] = [await sign("alice", BOARD_A), await sign("bob", BOARD_A)];
    expect([(await full(ask, a, BOARD_A))?.agent, (await full(ask, b, BOARD_A))?.agent]).toEqual(["alice", "bob"]);
    revoked.replace([{ jwt_sha256: await hashJwt(a) }]);
    expect(await full(ask, a, BOARD_A)).toBeUndefined();
    // A rule that is left out lets its tokens in again.
    revoked.replace([{ agent: "bob", issued_before: Date.now() + 60_000 }]);
    expect((await full(ask, a, BOARD_A))?.agent).toBe("alice");
    expect(await full(ask, b, BOARD_A)).toBeUndefined();
  });

  test("a list with a mistake throws and changes nothing", async () => {
    const { check, sign } = await newIssuer();
    const [a, b] = [await sign("alice", BOARD_A), await sign("bob", BOARD_A)];
    const said: string[] = [];
    const revoked = liveRevocations([{ jwt_sha256: await hashJwt(a) }], { warn: (m) => said.push(m) });
    const ask = check(revoked.list);
    let told = 0;
    (await full(ask, b, BOARD_A))!.standing!.onChange(() => told++);
    const good = { jwt_sha256: await hashJwt(b) };
    for (const list of [undefined, "[]", Promise.resolve([]), [good, {}], [good, { agent: "carol", issued_before: 1 }]]) {
      expect(() => revoked.replace(list as Revocation[])).toThrow(TypeError);
    }
    expect(() => revoked.replace(loadRevocations("[{"))).toThrow(SyntaxError);
    expect(await full(ask, a, BOARD_A)).toBeUndefined();
    expect((await full(ask, b, BOARD_A))?.agent).toBe("bob");
    expect([told, said]).toEqual([0, []]);
  });

  test("a list replaced while a JWT is being checked decides on that JWT", async () => {
    const { check, sign } = await newIssuer();
    const revoked = liveRevocations([]);
    const token = await sign("alice", BOARD_A);
    const rules = [{ jwt_sha256: await hashJwt(token) }];
    const asked = check(revoked.list)(token, resource(BOARD_A));
    revoked.replace(rules);
    expect(await asked).toBeUndefined();
  });

  test("standing: what the list says now of a JWT the check accepted before", async () => {
    const { check, sign } = await newIssuer();
    const revoked = liveRevocations([]);
    // Without a resource, the answer names the board of the fallback audience.
    const { standing, ...answer } = (await full(check(revoked.list, { audience: resource(BOARD_A) }), await sign("alice", BOARD_A)))!;
    expect(answer).toEqual({ agent: "alice", expiresAt: expect.any(Number), boards: [BOARD_A] });
    expect(standing!.current()).toEqual(answer);
    expect(standing!.expiresAt).toBe(answer.expiresAt!);
    const seen: unknown[] = [];
    const stop = standing!.onChange(() => seen.push(standing!.current()?.agent));
    revoked.replace([{ agent: "bob", issued_before: Date.now() + 60_000 }]);
    revoked.replace([{ agent: "alice", issued_before: Date.now() + 60_000 }]);
    expect(standing!.current()).toBeUndefined();
    revoked.replace([]);
    stop();
    revoked.replace([{ agent: "alice", issued_before: Date.now() + 60_000 }]);
    expect(seen).toEqual(["alice", undefined, "alice"]);
  });

  test("standing holds no token", async () => {
    const { check, sign } = await newIssuer();
    const token = await sign("alice", BOARD_A, 0, { note: "FAKE-claim" });
    const answer = (await full(check(liveRevocations([]).list), token, BOARD_A))!;
    const shown = Bun.inspect([answer, answer.standing!.current()], { depth: 10 });
    for (const part of [token, ...token.split("."), "FAKE-claim"]) expect(shown).not.toContain(part);
  });

  test("a listener that throws costs neither the swap nor the other listeners", async () => {
    const { check, sign } = await newIssuer();
    const said: string[] = [];
    const revoked = liveRevocations([], {
      warn: (m) => {
        said.push(m);
        throw new Error("no sink");
      },
    });
    const token = await sign("alice", BOARD_A);
    const standing = (await full(check(revoked.list), token, BOARD_A))!.standing!;
    let told = 0;
    standing.onChange(() => {
      throw new Error("FAKE-secret");
    });
    standing.onChange(() => told++);
    // One given to the list itself, which has no token.
    revoked.list.onChange(() => {
      throw new Error("FAKE-secret");
    });
    revoked.replace([{ jwt_sha256: await hashJwt(token) }]);
    expect(told).toBe(1);
    expect(standing.current()).toBeUndefined();
    const warning = "liveRevocations: a listener given to onChange threw, so what it guards may still be open. The new list is in force.";
    expect(said).toEqual([warning, warning]);
  });

  test("one list serves two checks", async () => {
    const [one, two] = [await newIssuer("https://one.test"), await newIssuer("https://two.test")];
    const revoked = liveRevocations([]);
    const asks = [
      [one.check(revoked.list), await one.sign("alice", BOARD_A)],
      [two.check(revoked.list), await two.sign("alice", BOARD_A)],
    ] as const;
    for (const [ask, token] of asks) expect((await full(ask, token, BOARD_A))?.agent).toBe("alice");
    revoked.replace([{ agent: "alice", issued_before: Date.now() + 60_000 }]);
    for (const [ask, token] of asks) expect(await full(ask, token, BOARD_A)).toBeUndefined();
  });
});

describe("a policy with a subject * row over a live list (F-05)", () => {
  const wildcard = { edges: [{ subject: "*", action: "send:message", resource: "bob" }] };
  const bound = async () => [await entry("alice", "ta", { boards: [BOARD_A] })];
  const open = async () => [await entry("alice", "ta", { boards: [BOARD_A] }), await entry("bob", "tb")];

  test("boardRestricted follows the list in force", async () => {
    const tokens = liveTokens(await bound());
    expect(boardRestricted(tokens.check)).toBe(true);
    tokens.replace(await open());
    expect(boardRestricted(tokens.check)).toBe(false);
    tokens.replace(await bound());
    expect(boardRestricted(tokens.check)).toBe(true);
  });

  test("a swap that lets in a token for every board warns, each time it happens", async () => {
    const said: string[] = [];
    const policySaid: string[] = [];
    const tokens = liveTokens(await bound(), { warn: (m) => said.push(m) });
    standalonePolicy(wildcard, { tokens: tokens.check, warn: (m) => policySaid.push(m) });
    expect(policySaid).toEqual([]);

    tokens.replace(await bound());
    expect(said).toEqual([]);
    tokens.replace(await open());
    expect(said).toEqual([expect.stringContaining('subject "*"')]);
    expect(said[0]).toContain("F-05");
    // Still open: said already.
    tokens.replace(await open());
    expect(said).toHaveLength(1);
    // Nobody at all is not every board, and it does not hide what follows.
    tokens.replace(await bound());
    tokens.replace([]);
    expect(said).toHaveLength(1);
    tokens.replace(await open());
    expect(said).toHaveLength(2);
    // A policy built now hears it at load, as ever.
    standalonePolicy(structuredClone(wildcard), { tokens: tokens.check, warn: (m) => policySaid.push(m) });
    expect(policySaid).toEqual([expect.stringContaining("not restricted to one board")]);
  });

  test("a policy that was warned at load is warned again after the list was closed and opened", async () => {
    const said: string[] = [];
    const tokens = liveTokens(await open(), { warn: (m) => said.push(m) });
    standalonePolicy(wildcard, { tokens: tokens.check, warn: () => {} });
    tokens.replace(await bound());
    tokens.replace(await open());
    expect(said).toHaveLength(1);
  });

  test("no policy with such a row, no warning", async () => {
    const said: string[] = [];
    const tokens = liveTokens(await bound(), { warn: (m) => said.push(m) });
    standalonePolicy({ edges: [{ subject: "alice", action: "send:message", resource: "bob" }] }, { tokens: tokens.check });
    tokens.replace(await open());
    expect(said).toEqual([]);
  });
});

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("a Bun host on a live list", () => {
  const cleanup: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    setSystemTime();
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  /** A host with one board for each of `names`, and MCP, A2A and wake for all of them behind `check`. */
  async function serve(check: TokenCheck, policy: Parameters<typeof standalonePolicy>[0] = { edges: [] }) {
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-live-tokens-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    // A wait of an `inbox` call sets a timer of its time, and these boards have no lease that would set another.
    let waiting = 0;
    const timers = {
      set: (fn: () => void, ms: number) => (waiting++, setTimeout(fn, ms)),
      clear: (timer: unknown) => (waiting--, clearTimeout(timer as Timer)),
    };
    const host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy: () => standalonePolicy(policy), onError: () => {}, timers });
    cleanup.push(() => host.close());
    const auth = (token: string, board: string) => authenticate(check, resource(board))(token);
    const wake = wakeHandler({ host, authenticate: auth });
    const a2a = a2aHandler({ host, authenticate: auth, locator: resource });
    const server = Bun.serve({
      port: 0,
      websocket: wake.websocket,
      async fetch(req, srv) {
        const r = await wake.fetch(req, srv);
        if (r !== undefined) return r ?? undefined;
        const a = await a2a(req);
        if (a !== undefined) return a;
        const board = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})\/mcp$/.exec(new URL(req.url).pathname)?.[1]!;
        return mcpHandler({ host, board, authenticate: auth })(req);
      },
    });
    cleanup.push(() => server.stop(true));
    const at = `127.0.0.1:${server.port}`;
    const post = (path: string, token: string, method: string, params: object) =>
      fetch(`http://${at}/boards/${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "A2A-Version": "1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    return {
      host,
      board: async () => (await host.create()).board,
      mcp: async (board: string, token: string) => (await post(`${board}/mcp`, token, "tools/list", {})).status,
      /** An `inbox` call that waits up to 50 seconds, once the host holds it. */
      async inbox(board: string, token: string, more: object = {}) {
        const before = waiting;
        const call = post(`${board}/mcp`, token, "tools/call", { name: "inbox", arguments: { board, wait_ms: 50_000, ...more } }).then(async (r) => ((await r.json()) as { result: { structuredContent: object } }).result.structuredContent);
        for (const end = Date.now() + 30_000; waiting === before; await Bun.sleep(2)) if (Date.now() > end) throw new Error("not held");
        return { call };
      },
      /** How many calls the host holds. */
      waiting: () => waiting,
      a2a: async (board: string, token: string) => (await post(`${board}/a2a`, token, "ListTasks", {})).status,
      async wake(board: string, agent: string, token: string) {
        const ws = new WebSocket(`ws://${at}/boards/${board}/partyline/wake/${agent}?v=1`, { headers: { Authorization: `Bearer ${token}` } } as unknown as string[]);
        const frames: string[] = [];
        const closed = Promise.withResolvers<{ code: number; reason: string }>();
        const first = Promise.withResolvers<void>();
        let open = true;
        ws.onmessage = (e) => (frames.push(String(e.data)), first.resolve());
        ws.onclose = (e) => ((open = false), closed.resolve({ code: e.code, reason: e.reason }), first.resolve());
        await first.promise;
        return {
          frames,
          closed: closed.promise,
          /** Whether the server still answers on it. */
          async alive() {
            const before = frames.length;
            if (open) ws.send("ping");
            const end = Date.now() + 30_000;
            while (open && frames.length === before && Date.now() < end) await Bun.sleep(5);
            return open && frames.length > before;
          },
        };
      },
    };
  }

  test("a removed token gets 401 on its next call everywhere, and its streams close with 4401; the others go on", async () => {
    const alice = await entry("alice", "ta");
    const bob = await entry("bob", "tb");
    const tokens = liveTokens([alice, bob, await entry("bob", "tb2")]);
    const s = await serve(tokens.check);
    const board = await s.board();
    for (const token of ["ta", "tb", "tb2"]) expect([await s.mcp(board, token), await s.a2a(board, token)]).toEqual([200, 200]);
    const [a, b, b2] = [await s.wake(board, "alice", "ta"), await s.wake(board, "bob", "tb"), await s.wake(board, "bob", "tb2")];

    tokens.replace([alice, bob]);
    expect(await b2.closed).toEqual({ code: 4401, reason: "token no longer accepted" });
    expect([await s.mcp(board, "tb2"), await s.a2a(board, "tb2")]).toEqual([401, 401]);
    expect((await s.wake(board, "bob", "tb2")).frames).toEqual([]);
    // The same agent's other token is still good.
    expect([await a.alive(), await b.alive()]).toEqual([true, true]);
    expect([await s.mcp(board, "tb"), await s.a2a(board, "tb")]).toEqual([200, 200]);

    // A bad list changes nothing; an empty one closes everything.
    expect(() => tokens.replace(loadTokens('[{"agent":"alice"}]'))).toThrow(TypeError);
    expect([await a.alive(), await b.alive(), await s.mcp(board, "ta")]).toEqual([true, true, 200]);
    tokens.replace([]);
    expect([(await a.closed).code, (await b.closed).code]).toEqual([4401, 4401]);
    expect([await s.mcp(board, "ta"), await s.a2a(board, "ta")]).toEqual([401, 401]);
  });

  test("a token given to another agent, or taken from one board, loses only those streams", async () => {
    const tokens = liveTokens([]);
    const s = await serve(tokens.check);
    const [one, two] = [await s.board(), await s.board()];
    tokens.replace([await entry("alice", "ta", { boards: [one, two] }), await entry("bob", "tb")]);
    const [a1, a2, b] = [await s.wake(one, "alice", "ta"), await s.wake(two, "alice", "ta"), await s.wake(one, "bob", "tb")];
    tokens.replace([await entry("alice", "ta", { boards: [one] }), await entry("carol", "tb")]);
    expect((await a2.closed).code).toBe(4401);
    expect((await b.closed).code).toBe(4401);
    expect(await a1.alive()).toBe(true);
    expect([await s.mcp(one, "ta"), await s.mcp(two, "ta")]).toEqual([200, 401]);
  });

  test("a stream closes at its token's expires_at, and a new expires_at moves that moment", async () => {
    // The clock stands still until the list has changed, so a slow machine takes none of this second.
    setSystemTime(new Date());
    const soon = Date.now() + 1_000;
    const tokens = liveTokens([await entry("alice", "ta", { expires_at: soon }), await entry("bob", "tb", { expires_at: soon }), await entry("carol", "tc")]);
    const s = await serve(tokens.check);
    const board = await s.board();
    const [a, b, c] = [await s.wake(board, "alice", "ta"), await s.wake(board, "bob", "tb"), await s.wake(board, "carol", "tc")];
    // bob's token is good for longer, carol's now ends.
    tokens.replace([await entry("alice", "ta", { expires_at: soon }), await entry("bob", "tb"), await entry("carol", "tc", { expires_at: soon })]);
    setSystemTime();
    expect(await a.closed).toEqual({ code: 4401, reason: "token expired" });
    expect(await c.closed).toEqual({ code: 4401, reason: "token expired" });
    expect(Date.now()).toBeGreaterThanOrEqual(soon - 1);
    expect(await b.alive()).toBe(true);
    expect([await s.mcp(board, "ta"), await s.a2a(board, "ta"), await s.mcp(board, "tb")]).toEqual([401, 401, 200]);
  });

  test("a new expires_at counts for a stream whose token was checked before it", async () => {
    // The clock stands still until the streams are open, so that the first list lets them in on a slow machine too.
    setSystemTime(new Date());
    const at = Date.now() + 500;
    const tokens = liveTokens([await entry("alice", "ta", { expires_at: at }), await entry("bob", "tb", { expires_at: at })]);
    // Hold both connections right after the list accepted their tokens.
    let held = 0;
    const both = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const s = await serve(async (token, r) => {
      const answer = await tokens.check(token, r);
      if (++held === 2) both.resolve();
      await go.promise;
      return answer;
    });
    const board = await s.board();
    const streams = [s.wake(board, "alice", "ta"), s.wake(board, "bob", "tb")];
    await both.promise;
    tokens.replace([await entry("alice", "ta"), await entry("bob", "tb", { expires_at: at + 60_000 })]);
    go.resolve();
    const [a, b] = await Promise.all(streams);
    setSystemTime();
    // A timer for the old expiry was set before this, and would have fired.
    await Bun.sleep(600);
    expect([await a!.alive(), await b!.alive()]).toEqual([true, true]);
  });

  test("JWT streams of a combined check outlast a swap, and a check that wraps the list passes its standing on", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwts = jwtTokens({ issuer: "https://issuer.test", jwks: { keys: [{ ...(await exportJWK(publicKey)), alg: "ES256" }] } });
    const tokens = liveTokens([await entry("alice", "ta")]);
    const either: TokenCheck = async (token, r) => (await tokens.check(token, r)) ?? (await jwts(token, r));
    const s = await serve(either);
    const board = await s.board();
    const jwt = await new SignJWT({}).setProtectedHeader({ alg: "ES256" }).setIssuer("https://issuer.test").setSubject("bob").setAudience(resource(board)).setExpirationTime("5m").sign(privateKey);
    const [a, b] = [await s.wake(board, "alice", "ta"), await s.wake(board, "bob", jwt)];
    tokens.replace([]);
    expect((await a.closed).code).toBe(4401);
    expect(await b.alive()).toBe(true);
  });

  test("a check of the deployment's own keeps its streams whatever happens to a list", async () => {
    const tokens = liveTokens([await entry("alice", "ta")]);
    const s = await serve(async (token) => (token === "own" ? "bob" : undefined));
    const board = await s.board();
    const b = await s.wake(board, "bob", "own");
    tokens.replace([]);
    expect(await b.alive()).toBe(true);
  });

  test("a call that was let in before the swap finishes; the next one is refused", async () => {
    const tokens = liveTokens([await entry("alice", "ta")]);
    // Hold the call right after its token was accepted.
    const accepted = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const s = await serve(async (token, r) => {
      const answer = await tokens.check(token, r);
      accepted.resolve();
      await go.promise;
      return answer;
    });
    const board = await s.board();
    const call = s.mcp(board, "ta");
    await accepted.promise;
    tokens.replace([]);
    go.resolve();
    expect(await call).toBe(200);
    expect(await s.mcp(board, "ta")).toBe(401);
  });

  const REFUSED = { error: "unauthenticated", message: "token refused after the wait: send the same call again", details: { retry: "same" } };

  test("a removed token ends the waits of its `inbox` calls at once, with no page; the others go on waiting", async () => {
    const [alice, bob] = [await entry("alice", "ta"), await entry("bob", "tb")];
    const tokens = liveTokens([alice, bob, await entry("bob", "tb2")]);
    const s = await serve(tokens.check, { edges: [{ subject: "alice", action: "send:message", resource: "bob" }] });
    const board = await s.board();
    const [stays, goes] = [await s.inbox(board, "tb"), await s.inbox(board, "tb2")];
    tokens.replace([alice, bob]);
    expect(await goes.call).toEqual(REFUSED);
    // The same call again gets the HTTP 401 at which a client renews its token, or reads a new one.
    expect(await s.mcp(board, "tb2")).toBe(401);
    expect(s.waiting()).toBe(1);
    await s.host.send("alice", { v: 1, board, message_id: "m1", recipient: "bob", kind: "message", payload: {} });
    expect(await stays.call).toMatchObject({ items: [{ envelope: { message_id: "m1" } }] });
    expect(s.waiting()).toBe(0);
  });

  test("a call that waits ends when its token goes to another agent, loses the board, or reaches a new expires_at", async () => {
    const tokens = liveTokens([]);
    const s = await serve(tokens.check);
    const [one, two] = [await s.board(), await s.board()];
    tokens.replace([await entry("alice", "ta", { boards: [one, two] }), await entry("bob", "tb"), await entry("carol", "tc")]);
    const [a1, a2, b, c] = [await s.inbox(one, "ta"), await s.inbox(two, "ta"), await s.inbox(one, "tb"), await s.inbox(one, "tc")];
    tokens.replace([await entry("alice", "ta", { boards: [one] }), await entry("dave", "tb"), await entry("carol", "tc", { expires_at: Date.now() + 400 })]);
    expect(await Promise.all([a2.call, b.call, c.call])).toEqual([REFUSED, REFUSED, REFUSED]);
    expect(s.waiting()).toBe(1);
    tokens.replace([]);
    expect(await a1.call).toEqual(REFUSED);
  });

  test("a revoked JWT ends the wait of its `inbox` call at once", async () => {
    const { check, sign } = await newIssuer();
    const revoked = liveRevocations([]);
    const s = await serve(check(revoked.list));
    const board = await s.board();
    const token = await sign("alice", board);
    const { call } = await s.inbox(board, token);
    revoked.replace([{ jwt_sha256: await hashJwt(token) }]);
    expect(await call).toEqual(REFUSED);
  });

  test("a JWT that `clockTolerance` lets in after its `exp` may wait too, until the check refuses it", async () => {
    const { check, sign } = await newIssuer();
    const revoked = liveRevocations([]);
    // A list that can say more later, and one that is asked at each check.
    for (const list of [revoked.list, async () => []]) {
      const tolerant = check(list, { clockTolerance: 60 });
      let good = true;
      const s = await serve(async (token, r) => (good ? tolerant(token, r) : undefined), { edges: [{ subject: "alice", action: "send:message", resource: "bob" }] });
      const board = await s.board();
      const token = await sign("bob", board, 10, { exp: Math.floor(Date.now() / 1_000) - 2 });
      const { call } = await s.inbox(board, token);
      await s.host.send("alice", { v: 1, board, message_id: "m1", recipient: "bob", kind: "message", payload: {} });
      expect(await call).toMatchObject({ items: [{ envelope: { message_id: "m1" } }] });

      const last = await s.inbox(board, token, { seen: 1 });
      good = false;
      await s.host.send("alice", { v: 1, board, message_id: "m2", recipient: "bob", kind: "message", payload: {} });
      expect(await last.call).toEqual(REFUSED);
    }
  });

  test("a revoked JWT gets 401 on its next call everywhere, and its streams close with 4401; the others go on", async () => {
    const { check, sign } = await newIssuer();
    const revoked = liveRevocations([]);
    const jwts = check(revoked.list);
    const statics = liveTokens([await entry("alice", "ta")]);
    const s = await serve(async (token, r) => (await statics.check(token, r)) ?? (await jwts(token, r)));
    const board = await s.board();
    const [old, young, bob] = [await sign("alice", board, 60), await sign("alice", board), await sign("bob", board, 60)];
    const good = [
      ["alice", young],
      ["bob", bob],
      ["alice", "ta"],
    ] as const;
    for (const token of [old, young, bob, "ta"]) expect([await s.mcp(board, token), await s.a2a(board, token)]).toEqual([200, 200]);
    const dead = await s.wake(board, "alice", old);
    const alive = await Promise.all(good.map(([agent, token]) => s.wake(board, agent, token)));

    revoked.replace([{ agent: "alice", issued_before: Date.now() - 30_000 }]);
    expect(await dead.closed).toEqual({ code: 4401, reason: "token no longer accepted" });
    expect([await s.mcp(board, old), await s.a2a(board, old)]).toEqual([401, 401]);
    expect((await s.wake(board, "alice", old)).frames).toEqual([]);
    const goOn = async () => {
      for (const [, token] of good) expect([await s.mcp(board, token), await s.a2a(board, token)]).toEqual([200, 200]);
      for (const stream of alive) expect(await stream.alive()).toBe(true);
    };
    await goOn();

    // A list with a mistake changes nothing.
    expect(() => revoked.replace(loadRevocations('[{"agent":"bob"}]'))).toThrow(TypeError);
    expect(await s.mcp(board, old)).toBe(401);
    await goOn();
  });

  test("a JWT revoked while its stream is being opened gets no stream", async () => {
    const { check, sign } = await newIssuer();
    const revoked = liveRevocations([]);
    const jwts = check(revoked.list);
    const accepted = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const s = await serve(async (token, r) => {
      const answer = await jwts(token, r);
      accepted.resolve();
      await go.promise;
      return answer;
    });
    const board = await s.board();
    const token = await sign("alice", board);
    const opening = s.wake(board, "alice", token);
    await accepted.promise;
    revoked.replace([{ jwt_sha256: await hashJwt(token) }]);
    go.resolve();
    const stream = await opening;
    expect(await stream.closed).toEqual({ code: 4401, reason: "token no longer accepted" });
    expect(stream.frames).toEqual([]);
  });

  test("a revocation list that fails or hangs gives 503, never access", async () => {
    const { check, sign } = await newIssuer();
    let list: () => Promise<Revocation[]> = async () => [];
    const s = await serve(check(() => list()));
    const board = await s.board();
    const token = await sign("alice", board);
    const refused = async () => {
      const [mcp, a2a, stream] = await Promise.all([s.mcp(board, token), s.a2a(board, token), s.wake(board, "alice", token)]);
      expect([mcp, a2a, (await stream.closed).code, stream.frames]).toEqual([503, 503, 1011, []]);
    };
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      list = async () => {
        throw new Error("store down");
      };
      await refused();
      list = () => new Promise(() => {});
      await refused();
      // The operator hears of each of them, but not the token.
      expect(log).toHaveBeenCalledTimes(6);
      expect(Bun.inspect(log.mock.calls)).not.toContain(token.split(".")[1]!);
    } finally {
      log.mockRestore();
    }
    list = async () => [];
    expect([await s.mcp(board, token), await s.a2a(board, token)]).toEqual([200, 200]);
    expect(await (await s.wake(board, "alice", token)).alive()).toBe(true);
  }, 60_000);

  test("a list from a function counts for the next call, and closes no stream", async () => {
    const { check, sign } = await newIssuer();
    let list: Revocation[] = [];
    const s = await serve(check(() => list));
    const board = await s.board();
    const token = await sign("alice", board);
    const stream = await s.wake(board, "alice", token);
    list = [{ jwt_sha256: await hashJwt(token) }];
    expect([await s.mcp(board, token), await s.a2a(board, token)]).toEqual([401, 401]);
    expect((await s.wake(board, "alice", token)).frames).toEqual([]);
    expect(await stream.alive()).toBe(true);
  });
});
