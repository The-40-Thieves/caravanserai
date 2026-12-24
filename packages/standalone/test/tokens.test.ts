import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, type JSONWebKeySet, type JWTPayload, SignJWT, UnsecuredJWT } from "jose";
import { authenticate, boardRestricted, hashToken, isAgentId, jwtTokens, resourceValidator, staticTokens, type TokenCheck } from "../src/tokens";

const BOARD_A = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const BOARD_B = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
const RES_A = `https://board.test/boards/${BOARD_A}`;
const RES_B = `https://board.test/boards/${BOARD_B}`;

describe("isAgentId", () => {
  test("follows the section 2 grammar", () => {
    expect(isAgentId("alice")).toBe(true);
    expect(isAgentId("a@b")).toBe(true);
    expect(isAgentId("x".repeat(256))).toBe(true);
    expect(isAgentId("@board")).toBe(false);
    expect(isAgentId("@alice")).toBe(false);
    expect(isAgentId("")).toBe(false);
    expect(isAgentId("x".repeat(257))).toBe(false);
    expect(isAgentId("al ice")).toBe(false);
    expect(isAgentId(42)).toBe(false);
  });
});

describe("staticTokens", () => {
  test("hashToken is 64 lowercase hex digits", async () => {
    expect(await hashToken("tok")).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashToken("tok")).toBe(await hashToken("tok"));
  });

  test("a listed token maps to its agent; others are refused", async () => {
    const check = staticTokens([
      { agent: "alice", sha256: await hashToken("tok-alice") },
      { agent: "bob", sha256: await hashToken("tok-bob") },
    ]);
    expect(await check("tok-alice")).toMatchObject({ agent: "alice" });
    expect(await check("tok-bob", RES_A)).toMatchObject({ agent: "bob" });
    expect(await check("tok-carol")).toBeUndefined();
    expect(await check("")).toBeUndefined();
    expect(await check(await hashToken("tok-alice"))).toBeUndefined();
  });

  test("a board restriction needs a listed board resource", async () => {
    const check = staticTokens([{ agent: "alice", sha256: await hashToken("t"), boards: [BOARD_A] }]);
    expect(await check("t", RES_A)).toMatchObject({ agent: "alice" });
    expect(await check("t", RES_B)).toBeUndefined();
    expect(await check("t")).toBeUndefined();
    expect(await check("t", "not a url")).toBeUndefined();
    expect(await check("t", `${RES_A}/mcp`)).toBeUndefined();
  });

  test("a malformed list throws at construction", async () => {
    const h = await hashToken("t");
    expect(() => staticTokens([{ agent: "@board", sha256: h }])).toThrow(/agent/);
    expect(() => staticTokens([{ agent: "@alice", sha256: h }])).toThrow(/agent/);
    expect(() => staticTokens([{ agent: "al ice", sha256: h }])).toThrow(/agent/);
    expect(() => staticTokens([{ agent: "alice", sha256: h.toUpperCase() }])).toThrow(/sha256/);
    expect(() => staticTokens([{ agent: "alice", sha256: h.slice(1) }])).toThrow(/sha256/);
    expect(() => staticTokens([{ agent: "alice", sha256: h }, { agent: "bob", sha256: h }])).toThrow(/duplicate/);
    expect(() => staticTokens([{ agent: "alice", sha256: h, boards: ["nope"] }])).toThrow(/board/);
  });
});

const ISSUER = "https://issuer.test";

let priv: CryptoKey;
let jwks: JSONWebKeySet;
let otherPriv: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256");
  priv = pair.privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256" }] };
  otherPriv = (await generateKeyPair("ES256")).privateKey;
});

async function sign(claims: JWTPayload, opts: { key?: CryptoKey; kid?: string; exp?: string | number | null } = {}): Promise<string> {
  const jwt = new SignJWT({ iss: ISSUER, sub: "alice", aud: RES_A, ...claims })
    .setProtectedHeader({ alg: "ES256", kid: opts.kid ?? "k1" })
    .setIssuedAt();
  if (opts.exp !== null) jwt.setExpirationTime(opts.exp ?? "5m");
  return jwt.sign(opts.key ?? priv);
}

describe("jwtTokens", () => {
  test("a token without kid is tried against every candidate key", async () => {
    const second = await generateKeyPair("ES256");
    const set: JSONWebKeySet = {
      keys: [
        { ...(await exportJWK(second.publicKey)), kid: "k2", alg: "ES256" },
        ...jwks.keys,
      ],
    };
    const noKid = (key: CryptoKey) =>
      new SignJWT({ iss: ISSUER, sub: "alice", aud: RES_A }).setProtectedHeader({ alg: "ES256" }).setExpirationTime("5m").sign(key);
    const check = jwtTokens({ issuer: ISSUER, jwks: set });
    expect(await check(await noKid(priv), RES_A)).toMatchObject({ agent: "alice" });
    // No candidate verifies: a bad token, not a failed check.
    expect(await check(await noKid(otherPriv), RES_A)).toBeUndefined();
  });

  test("changing the algorithms array afterwards changes nothing", async () => {
    const algorithms = ["ES256"];
    const check = jwtTokens({ issuer: ISSUER, jwks, algorithms });
    algorithms.push("HS256");
    algorithms.splice(0, 1);
    expect(await check(await sign({}), RES_A)).toMatchObject({ agent: "alice" });
  });

  test("a valid token maps to its subject", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks });
    expect(await check(await sign({}), RES_A)).toMatchObject({ agent: "alice" });
  });

  test("wrong issuer, expired, missing exp and bad signature are refused", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks });
    expect(await check(await sign({ iss: "https://evil.test" }), RES_A)).toBeUndefined();
    expect(await check(await sign({}, { exp: Math.floor(Date.now() / 1000) - 60 }), RES_A)).toBeUndefined();
    expect(await check(await sign({}, { exp: null }), RES_A)).toBeUndefined();
    expect(await check(await sign({}, { key: otherPriv }), RES_A)).toBeUndefined();
    expect(await check(await sign({}, { kid: "unknown" }), RES_A)).toBeUndefined();
    expect(await check("not.a.jwt", RES_A)).toBeUndefined();
    expect(await check("", RES_A)).toBeUndefined();
  });

  test("clockTolerance admits a just-expired token", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks, clockTolerance: 120 });
    expect(await check(await sign({}, { exp: Math.floor(Date.now() / 1000) - 60 }), RES_A)).toMatchObject({ agent: "alice" });
  });

  test("a resource binds the audience (RFC 8707)", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks, audience: RES_B });
    expect(await check(await sign({ aud: [RES_B, RES_A] }), RES_A)).toMatchObject({ agent: "alice" });
    // The configured audience does not stand in for the resource.
    expect(await check(await sign({ aud: RES_B }), RES_A)).toBeUndefined();
    expect(await check(await sign({ aud: "https://elsewhere.test" }), RES_A)).toBeUndefined();
  });

  test("a resource that is not a board resource is refused", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks });
    const elsewhere = "https://board.test/admin";
    expect(await check(await sign({ aud: elsewhere }), elsewhere)).toBeUndefined();
    expect(await check(await sign({ aud: "not a url" }), "not a url")).toBeUndefined();
    expect(await check(await sign({}), RES_A)).toMatchObject({ agent: "alice" });
  });

  test("without a resource the configured audience must match", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks, audience: "caravanserai" });
    expect(await check(await sign({ aud: "caravanserai" }))).toMatchObject({ agent: "alice" });
    expect(await check(await sign({ aud: "other" }))).toBeUndefined();
  });

  test("no audience and no resource refuses every token", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks });
    expect(await check(await sign({}))).toBeUndefined();
    expect(await check(await sign({ aud: "anything" }))).toBeUndefined();
  });

  test("alg none and HS256 are refused", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks });
    const exp = Math.floor(Date.now() / 1000) + 300;
    const none = new UnsecuredJWT({ iss: ISSUER, sub: "alice", aud: RES_A, exp }).encode();
    expect(await check(none, RES_A)).toBeUndefined();
    const secret = new TextEncoder().encode("s".repeat(32));
    const hs = await new SignJWT({ iss: ISSUER, sub: "alice", aud: RES_A, exp }).setProtectedHeader({ alg: "HS256", kid: "k1" }).sign(secret);
    expect(await check(hs, RES_A)).toBeUndefined();
    expect(() => jwtTokens({ issuer: ISSUER, jwks, algorithms: ["HS256"] })).toThrow(/HS256/);
    expect(() => jwtTokens({ issuer: ISSUER, jwks, algorithms: ["none"] })).toThrow(/none/);
    expect(() => jwtTokens({ issuer: ISSUER, jwks, algorithms: [] })).toThrow();
  });

  test("a subject outside the agent_id grammar is refused", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks });
    expect(await check(await sign({ sub: "@board" }), RES_A)).toBeUndefined();
    expect(await check(await sign({ sub: "has space" }), RES_A)).toBeUndefined();
    expect(await check(await sign({ sub: undefined }), RES_A)).toBeUndefined();
  });

  test("agentClaim picks the claim", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks, agentClaim: "agent", warn: () => {} });
    expect(await check(await sign({ agent: "builder-1" }), RES_A)).toMatchObject({ agent: "builder-1" });
    expect(await check(await sign({}), RES_A)).toBeUndefined();
    expect(await check(await sign({ agent: 7 }), RES_A)).toBeUndefined();
  });

  test("an agentClaim other than sub warns once, at load (F-04)", () => {
    const warnings: string[] = [];
    jwtTokens({ issuer: ISSUER, jwks, warn: (m) => warnings.push(m) });
    jwtTokens({ issuer: ISSUER, jwks, agentClaim: "sub", warn: (m) => warnings.push(m) });
    expect(warnings).toEqual([]);
    jwtTokens({ issuer: ISSUER, jwks, agentClaim: "preferred_username", warn: (m) => warnings.push(m) });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('agentClaim is "preferred_username", not "sub"');
    expect(warnings[0]).toContain("the user cannot change");
    expect(() => jwtTokens({ issuer: ISSUER, jwks, agentClaim: "" })).toThrow("agentClaim");
  });
});

describe("boardRestricted", () => {
  test("static tokens are restricted only when every entry names boards", async () => {
    const sha256 = await hashToken("t1");
    const other = await hashToken("t2");
    expect(boardRestricted(staticTokens([{ agent: "a", sha256, boards: [BOARD_A] }]))).toBe(true);
    expect(boardRestricted(staticTokens([{ agent: "a", sha256, boards: [BOARD_A] }, { agent: "b", sha256: other }]))).toBe(false);
    expect(boardRestricted(staticTokens([]))).toBe(false);
  });

  test("a JWT check is restricted unless it has a fallback audience", () => {
    expect(boardRestricted(jwtTokens({ issuer: ISSUER, jwks }))).toBe(true);
    expect(boardRestricted(jwtTokens({ issuer: ISSUER, jwks, audience: "caravanserai" }))).toBe(false);
  });

  test("unknown for a check built elsewhere", () => {
    expect(boardRestricted(async () => "alice")).toBeUndefined();
  });
});

describe("jwtTokens with a remote JWKS", () => {
  let server: ReturnType<typeof Bun.serve>;
  let fetches = 0;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/jwks") {
          fetches++;
          return Response.json(jwks);
        }
        if (path === "/garbage") return new Response("not json");
        return new Response("no", { status: 500 });
      },
    });
  });
  afterAll(() => server.stop(true));

  test("keys are fetched once and cached", async () => {
    const check = jwtTokens({ issuer: ISSUER, jwks: new URL("/jwks", server.url) });
    expect(await check(await sign({}), RES_A)).toMatchObject({ agent: "alice" });
    expect(await check(await sign({ sub: "bob" }), RES_A)).toMatchObject({ agent: "bob" });
    expect(fetches).toBe(1);
  });

  test("a JWKS that cannot be fetched or parsed throws", async () => {
    const token = await sign({});
    await expect(jwtTokens({ issuer: ISSUER, jwks: new URL("/down", server.url) })(token, RES_A)).rejects.toThrow();
    await expect(jwtTokens({ issuer: ISSUER, jwks: new URL("/garbage", server.url) })(token, RES_A)).rejects.toThrow();
    // Nothing listening: a network error.
    await expect(jwtTokens({ issuer: ISSUER, jwks: new URL("http://127.0.0.1:1/jwks") })(token, RES_A)).rejects.toThrow();
  });
});

describe("adapters", () => {
  test("resourceValidator: the Worker's validator shape", async () => {
    const validate = resourceValidator(staticTokens([{ agent: "alice", sha256: await hashToken("t"), boards: [BOARD_A] }]));
    expect(await validate(RES_A, "t")).toEqual({ props: {}, audience: RES_A, userId: "alice" });
    expect(await validate(RES_B, "t")).toBeNull();
    expect(await validate(RES_A, "wrong")).toBeNull();
  });

  test("resourceValidator passes a JWT's expiry on", async () => {
    const validate = resourceValidator(jwtTokens({ issuer: ISSUER, jwks }));
    const exp = Math.floor(Date.now() / 1000) + 300;
    expect(await validate(RES_A, await sign({}, { exp }))).toEqual({ props: {}, audience: RES_A, userId: "alice", expiresAt: exp });
    expect(await validate(RES_B, await sign({}, { exp }))).toBeNull();
  });

  test("resourceValidator propagates a JWKS failure", async () => {
    const validate = resourceValidator(jwtTokens({ issuer: ISSUER, jwks: new URL("http://127.0.0.1:1/jwks") }));
    await expect(validate(RES_A, await sign({}))).rejects.toThrow();
  });

  test("resourceValidator and authenticate re-check a foreign check's result", async () => {
    for (const bad of [async () => "@board", async () => ({ agent: "@board" })]) {
      expect(await resourceValidator(bad)(RES_A, "t")).toBeNull();
      expect(await authenticate(bad)("t")).toBeUndefined();
    }
  });

  test("a check combined from two keeps the expiry and the boards each verified", async () => {
    const statics = staticTokens([{ agent: "alice", sha256: await hashToken("ta") }]);
    const either: TokenCheck = async (t, r) => (await statics(t, r)) ?? (await jwtTokens({ issuer: ISSUER, jwks, audience: RES_A })(t, r));
    const exp = Math.floor(Date.now() / 1000) + 300;
    const token = await sign({ sub: "bob" }, { exp });
    expect(await authenticate(either)("ta")).toEqual({ agent: "alice" });
    expect(await authenticate(either)(token)).toEqual({ agent: "bob", expiresAt: exp, boards: [BOARD_A] });
    expect(await authenticate(either, RES_A)(token)).toEqual({ agent: "bob", expiresAt: exp, boards: [BOARD_A] });
    expect(await authenticate(either, RES_B)(token)).toBeUndefined();
    expect(await resourceValidator(either)(RES_A, token)).toEqual({ props: {}, audience: RES_A, userId: "bob", expiresAt: exp });
  });

  test("a check that answers with boards is held to them, though it did not look at the resource", async () => {
    const check: TokenCheck = async () => ({ agent: "bob", boards: [BOARD_A] });
    expect(await authenticate(check, RES_A)("t")).toEqual({ agent: "bob", boards: [BOARD_A] });
    expect(await authenticate(check, RES_B)("t")).toBeUndefined();
    expect(await resourceValidator(check)(RES_A, "t")).toEqual({ props: {}, audience: RES_A, userId: "bob" });
    expect(await resourceValidator(check)(RES_B, "t")).toBeNull();
    expect(await resourceValidator(check)("https://board.test/admin", "t")).toBeNull();
  });

  test("authenticate: the Bun handler's shape, with an optional fixed resource", async () => {
    const entries = [
      { agent: "alice", sha256: await hashToken("ta") },
      { agent: "bob", sha256: await hashToken("tb"), boards: [BOARD_A] },
    ];
    const open = authenticate(staticTokens(entries));
    expect(await open("ta")).toEqual({ agent: "alice" });
    expect(await open("tb")).toBeUndefined();
    expect(await open("nope")).toBeUndefined();
    const pinned = authenticate(staticTokens(entries), RES_A);
    expect(await pinned("tb")).toEqual({ agent: "bob", boards: [BOARD_A] });
  });
});
