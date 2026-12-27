import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { exportJWK, generateKeyPair, type JSONWebKeySet, type JWTPayload, SignJWT, UnsecuredJWT } from "jose";
import {
  authenticate,
  boardRestricted,
  hashToken,
  isAgentId,
  jwtTokens,
  loadTokens,
  parseTokens,
  resourceValidator,
  type StaticToken,
  staticTokens,
  type TokenCheck,
} from "../src/tokens";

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

/** Hashes in the right form, of no token. */
const H1 = "1".repeat(64);
const H2 = "2".repeat(64);

const thrown = (f: () => unknown): Error => {
  try {
    f();
  } catch (e) {
    return e as Error;
  }
  throw new Error("did not throw");
};

describe("a strict token list", () => {
  /** Every way in: a list built in code or by JSON.parse, and a file's text. */
  const ways: [string, (text: string) => unknown][] = [
    ["staticTokens", (text) => staticTokens(JSON.parse(text))],
    ["parseTokens", (text) => parseTokens(JSON.parse(text))],
    ["loadTokens", (text) => loadTokens(text)],
  ];

  for (const [name, read] of ways) {
    test(`${name} refuses a member that is not agent, sha256, boards or expires_at`, () => {
      for (const member of ["board", "Boards", "boards ", "__proto__", "constructor", "toString", "comment", "Agent", "expiresAt", "expires", "exp", ""]) {
        const text = `[{"agent":"bob","sha256":"${H1}"},{"agent":"alice","sha256":"${H2}",${JSON.stringify(member)}:["${BOARD_A}"]}]`;
        const e = thrown(() => read(text));
        expect([member, e.constructor]).toEqual([member, TypeError]);
        expect(e.message).toBe("static token 1: unknown member; an entry has only agent, sha256, boards and expires_at");
      }
    });

    test(`${name} refuses a list or an entry of the wrong type`, () => {
      const entry = `{"agent":"alice","sha256":"${H1}"}`;
      for (const text of ["null", "{}", entry, '"x"', "7", "true"]) {
        expect(() => read(text)).toThrow(new TypeError("static token list: must be an array"));
      }
      for (const bad of ["null", `[${entry}]`, "[]", '"x"', "7", "true"]) {
        expect(() => read(`[${entry},${bad}]`)).toThrow(new TypeError("static token 1: must be an object"));
      }
    });

    test(`${name} refuses a bad member, with the same words as ever`, () => {
      const bad: [string, string][] = [
        [`{"sha256":"${H1}"}`, "agent is not an agent_id"],
        [`{"agent":"@board","sha256":"${H1}"}`, "agent is not an agent_id"],
        [`{"agent":7,"sha256":"${H1}"}`, "agent is not an agent_id"],
        [`{"agent":"alice"}`, "sha256 must be 64 lowercase hex digits"],
        [`{"agent":"alice","sha256":"${"A".repeat(64)}"}`, "sha256 must be 64 lowercase hex digits"],
        [`{"agent":"alice","sha256":["${H1}"]}`, "sha256 must be 64 lowercase hex digits"],
        [`{"agent":"alice","sha256":"${H1}","boards":null}`, "boards must be an array"],
        [`{"agent":"alice","sha256":"${H1}","boards":"${BOARD_A}"}`, "boards must be an array"],
        [`{"agent":"alice","sha256":"${H1}","boards":["${BOARD_A}","nope"]}`, "bad board id"],
        [`{"agent":"alice","sha256":"${H1}","boards":[["${BOARD_A}"]]}`, "bad board id"],
        [`{"agent":"alice","sha256":"${H2}"}`, "duplicate sha256"],
        // Seconds, a fraction, microseconds, and what is no number.
        ...["1797035468", "0", "-1797035468174", "1797035468174.5", "1797035468174000", "null", "true", '"1797035468174"', '"2026-12-31"', "[1797035468174]"].map(
          (at): [string, string] => [`{"agent":"alice","sha256":"${H1}","expires_at":${at}}`, "expires_at must be whole milliseconds since the Unix epoch"],
        ),
      ];
      for (const [entry, reason] of bad) {
        expect(() => read(`[{"agent":"bob","sha256":"${H2}"},${entry}]`)).toThrow(new TypeError(`static token 1: ${reason}`));
      }
    });

    test(`${name} takes an empty list, no boards at all, and one agent twice`, () => {
      const good = ["[]", `[{"agent":"alice","sha256":"${H1}","boards":[]}]`, `[{"agent":"alice","sha256":"${H1}"},{"agent":"alice","sha256":"${H2}"}]`];
      for (const text of good) expect(() => read(text)).not.toThrow();
    });
  }

  test("a list built in code is held to the same rules", () => {
    const refuse = (list: unknown, message: string) => {
      expect(() => parseTokens(list)).toThrow(new TypeError(message));
      expect(() => staticTokens(list as StaticToken[])).toThrow(new TypeError(message));
    };
    const entry = { agent: "alice", sha256: H1 };
    refuse(undefined, "static token list: must be an array");
    refuse(new Set([entry]), "static token list: must be an array");
    refuse({ length: 1, 0: entry }, "static token list: must be an array");
    // Holes, in the list and in boards.
    const holes: unknown[] = [entry];
    holes.length = 2;
    refuse(holes, "static token 1: must be an object");
    refuse([{ ...entry, boards: new Array(1) }], "static token 0: bad board id");
    // Only JSON-style objects: a class instance, or an object with another
    // prototype, can hold a member that is not its own.
    class Entry {
      agent = "alice";
      sha256 = H1;
    }
    refuse([new Entry()], "static token 0: must be an object");
    refuse([new Map(Object.entries(entry))], "static token 0: must be an object");
    refuse([Object.assign(Object.create({ board: [BOARD_A] }), entry)], "static token 0: must be an object");
    refuse([() => entry], "static token 0: must be an object");
    // Members that Object.keys leaves out.
    const unknown = "static token 0: unknown member; an entry has only agent, sha256, boards and expires_at";
    refuse([{ ...entry, [Symbol("board")]: [BOARD_A] }], unknown);
    refuse([Object.defineProperty({ ...entry }, "board", { value: [BOARD_A], enumerable: false })], unknown);
    refuse([{ ...entry, board: undefined }], unknown);
    // An object without a prototype is as plain as one with Object's.
    expect(parseTokens([Object.assign(Object.create(null), entry)])).toEqual([entry]);
  });

  test("boards left undefined in code means no restriction", async () => {
    const list = [{ agent: "alice", sha256: await hashToken("t"), boards: undefined }];
    expect(Object.keys(parseTokens(list)[0]!)).toEqual(["agent", "sha256"]);
    expect(await staticTokens(list)("t", RES_B)).toEqual({ agent: "alice" });
  });

  test("the copy shares nothing with the input", async () => {
    const list: StaticToken[] = [{ agent: "alice", sha256: await hashToken("t"), boards: [BOARD_A] }];
    const before = structuredClone(list);
    const copy = parseTokens(list);
    const check = staticTokens(list);
    expect(copy).toEqual(before);
    list[0]!.agent = "mallory";
    list[0]!.boards!.push(BOARD_B);
    delete list[0]!.boards;
    list.push({ agent: "mallory", sha256: await hashToken("u") });
    expect(copy).toEqual(before);
    expect(await check("t", RES_A)).toEqual({ agent: "alice" });
    expect(await check("t", RES_B)).toBeUndefined();
    expect(await check("u", RES_A)).toBeUndefined();
  });

  test("each member is read once, so what was checked is what is used", async () => {
    let reads = 0;
    const entry = {
      agent: "alice",
      sha256: await hashToken("t"),
      get boards() {
        return reads++ === 0 ? [BOARD_A] : undefined;
      },
    };
    const check = staticTokens([entry]);
    expect(reads).toBe(1);
    expect(await check("t", RES_B)).toBeUndefined();
  });
});

describe("expires_at", () => {
  test("is milliseconds, and the token is refused from that moment", async () => {
    const at = Date.now() + 60_000;
    const sha256 = await hashToken("t");
    const list = loadTokens(`[{"agent":"alice","sha256":"${sha256}","expires_at":${at}}]`);
    expect(list).toEqual([{ agent: "alice", sha256, expires_at: at }]);
    const check = staticTokens(list);
    // `expiresAt` is seconds, as a JWT's `exp`.
    expect(await check("t", RES_A)).toEqual({ agent: "alice", expiresAt: at / 1000 });
    expect(await authenticate(check)("t")).toEqual({ agent: "alice", expiresAt: at / 1000 });
    expect(await resourceValidator(check)(RES_A, "t")).toMatchObject({ userId: "alice", expiresAt: at / 1000 });
    const clock = spyOn(Date, "now");
    try {
      clock.mockReturnValue(at - 1);
      expect(await check("t")).toMatchObject({ agent: "alice" });
      clock.mockReturnValue(at);
      expect(await check("t")).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  test("a list may hold tokens that have expired already", async () => {
    const check = staticTokens([
      { agent: "alice", sha256: await hashToken("old"), expires_at: Date.now() - 1 },
      { agent: "alice", sha256: await hashToken("new") },
    ]);
    expect(await check("old")).toBeUndefined();
    expect(await check("new")).toEqual({ agent: "alice" });
  });

  test("left undefined in code means no expiry", () => {
    expect(Object.keys(parseTokens([{ agent: "alice", sha256: H1, expires_at: undefined }])[0]!)).toEqual(["agent", "sha256"]);
  });
});

describe("loadTokens", () => {
  test("a list from a file's text works end to end", async () => {
    const list: StaticToken[] = [
      { agent: "alice", sha256: await hashToken("tok-alice") },
      { agent: "bob", sha256: await hashToken("tok-bob"), boards: [BOARD_A] },
      { agent: "bob", sha256: await hashToken("tok-none"), boards: [] },
    ];
    const text = JSON.stringify(list, null, 2);
    expect(loadTokens(text)).toEqual(list);
    expect(loadTokens(text.replaceAll("\n", "\r\n"))).toEqual(list);
    const check = staticTokens(loadTokens(text));
    expect(await check("tok-alice", RES_B)).toEqual({ agent: "alice" });
    expect(await check("tok-alice")).toEqual({ agent: "alice" });
    expect(await check("tok-bob", RES_A)).toEqual({ agent: "bob" });
    expect(await check("tok-bob", RES_B)).toBeUndefined();
    expect(await check("tok-bob")).toBeUndefined();
    expect(await check("tok-none", RES_A)).toBeUndefined();
    expect(await check("tok-carol", RES_A)).toBeUndefined();
    expect(boardRestricted(staticTokens(loadTokens(JSON.stringify(list.slice(1)))))).toBe(true);
    expect(boardRestricted(check)).toBe(false);
  });

  test("a repeated member name is refused, however it is spelled", () => {
    const twice = "static token list: a member name appears twice in one object, line 1";
    const boards = `"boards":["${BOARD_A}"]`;
    const lists = [
      `[{"agent":"alice","agent":"alice","sha256":"${H1}"}]`,
      `[{"agent":"alice","sha256":"${H1}","sha256":"${H1}"}]`,
      `[{"agent":"alice","sha256":"${H1}",${boards},"boards":["${BOARD_B}"]}]`,
      `[{"agent":"alice","sha256":"${H1}",${boards},"bo\\u0061rds":["${BOARD_B}"]}]`,
      `[{"agent":"alice","sha256":"${H1}","bo\\u0061rds":["${BOARD_A}"],"bo\\u0061rds":["${BOARD_B}"]}]`,
      `[{"agent":"alice","sha256":"${H1}","comment":1,"comment":2}]`,
    ];
    for (const text of lists) {
      // JSON.parse keeps the last one and says nothing.
      expect(JSON.parse(text)).toHaveLength(1);
      const e = thrown(() => loadTokens(text));
      expect(e).toBeInstanceOf(SyntaxError);
      expect(e.message).toBe(twice);
    }
    // The entry that matters most: the last `boards` would win.
    expect(() => staticTokens(JSON.parse(lists[2]!))).not.toThrow();
  });

  test("text that does not parse gives the reason and the line", () => {
    const entry = `{ "agent": "alice", "sha256": "${H1}" }`;
    const syntax: [string, number][] = [
      ["", 1],
      ["[", 1],
      ["nope", 1],
      [`[\n  ${entry},\n]`, 3], // trailing comma
      [`[\n  ${entry}\n  ${entry}\n]`, 3], // missing comma
      [`[\n  // a comment\n  ${entry}\n]`, 2],
      [`[\n  ${entry}\n] x`, 3], // text after the list, on the last line
      [`[\n  ${entry}`, 2], // ends early, on the last line
      [`[\n  {\n    "agent": "alice,\n    "sha256": "${H1}"\n  }\n]`, 3], // unclosed string
      [`[\n  {\n    "agent": "alice\\\n    "sha256": "${H1}"\n  }\n]`, 3], // the same after a backslash
    ];
    for (const [text, line] of syntax) {
      for (const t of [text, text.replaceAll("\n", "\r\n"), text.replaceAll("\n", "\r")]) {
        const e = thrown(() => loadTokens(t));
        expect(e).toBeInstanceOf(SyntaxError);
        expect([t, e.message]).toEqual([t, `static token list: not valid JSON, line ${line}`]);
      }
    }
    const others: [string, string][] = [
      [`[\n{ "agent": "a",\n  "sha256": "${H1}",\n  "agent": "b" }]`, "a member name appears twice in one object, line 4"],
      ['[\n"\\ud800"]', "a string has half of a surrogate pair, line 2"],
      // Found before the parser starts, so without a line.
      ['[\n"\ud800"]', "a string has half of a surrogate pair"],
      ["[\n1e999]", "a number is too large, line 2"],
      ["\n" + "[".repeat(33), "arrays and objects are nested too deep, line 2"],
    ];
    for (const [text, reason] of others) {
      expect(() => loadTokens(text)).toThrow(new SyntaxError(`static token list: ${reason}`));
    }
  });
});

describe("a refused token list says nothing that is in it", () => {
  // A person may have pasted the token itself, in any place.
  const SECRET = "FAKE-raw-token-5f0c";
  const AGENT = "agent-name-9b2e";
  const ok = `"agent":"${AGENT}","sha256":"${H1}"`;

  /** Everything an error can carry to a log. */
  function said(e: unknown): string {
    if (!(e instanceof Error)) return String(e);
    const own = Reflect.ownKeys(e).map((k) => `${String(k)}: ${said((e as unknown as Record<PropertyKey, unknown>)[k])}`);
    return [String(e), e.name, e.message, e.stack, said(e.cause ?? ""), ...own].join("\n");
  }

  const refused: [string, () => unknown][] = [];
  const lists: Record<string, string> = {
    "the whole list": `"${SECRET}"`,
    "a member of an object in place of the list": `{"${SECRET}":"${SECRET}"}`,
    "an entry": `["${SECRET}"]`,
    "a nested entry": `[["${SECRET}"]]`,
    "an unknown member's name": `[{${ok},"${SECRET}":1}]`,
    "an unknown member's value": `[{${ok},"token":"${SECRET}"}]`,
    "the agent": `[{"agent":"${SECRET} ","sha256":"${H1}"}]`,
    "the sha256": `[{"agent":"${AGENT}","sha256":"${SECRET}"}]`,
    "the boards": `[{${ok},"boards":"${SECRET}"}]`,
    "a board id": `[{${ok},"boards":["${SECRET}"]}]`,
    "a repeated hash": `[{${ok}},{${ok}}]`,
    "the entry before a bad one": `[{"agent":"${SECRET}","sha256":"${H1}"},{"agent":"${SECRET}","sha256":"x"}]`,
  };
  for (const [where, text] of Object.entries(lists)) {
    refused.push([`staticTokens: ${where}`, () => staticTokens(JSON.parse(text))]);
    refused.push([`parseTokens: ${where}`, () => parseTokens(JSON.parse(text))]);
    refused.push([`loadTokens: ${where}`, () => loadTokens(text)]);
  }
  const texts: Record<string, string> = {
    "no JSON at all": SECRET,
    "a value without quotes": `[{"agent":${SECRET}}]`,
    "a name without quotes": `[{${SECRET}:1}]`,
    "just before the mistake": `["${SECRET}" x]`,
    "just after the mistake": `[,"${SECRET}"]`,
    "an unclosed string": `[{"agent":"${SECRET}`,
    "a line break in the string": `[{"agent":"${SECRET}\n"}]`,
    "a bad escape in the string": `[{"agent":"\\x${SECRET}"}]`,
    "after the list": `[] ${SECRET}`,
    "a repeated name": `[{"${SECRET}":1,"${SECRET}":2}]`,
    "the value of a repeated name": `[{"agent":"${SECRET}","agent":"${SECRET}"}]`,
    "beside half of a surrogate pair": `["${SECRET}\ud800"]`,
  };
  for (const [where, text] of Object.entries(texts)) refused.push([`loadTokens: ${where}`, () => loadTokens(text)]);

  for (const [name, f] of refused) {
    test(name, () => {
      const e = thrown(f);
      expect(e.message).toStartWith("static token");
      expect(e.cause).toBeUndefined();
      const all = said(e);
      for (const secret of [SECRET, "5f0c", AGENT, H1]) expect(all).not.toContain(secret);
    });
  }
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
