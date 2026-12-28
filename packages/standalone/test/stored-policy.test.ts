// A token list and a policy kept in a store: staticTokens over a function,
// and storedPolicy, both for the Durable Object host. No server and no wasm.

import { describe, expect, setSystemTime, test } from "bun:test";
import { boardRestricted, ConfigError, hashToken, liveTokens, loadTokens, type PolicyOptions, resourceValidator, standalonePolicy, staticTokens, type StaticToken, storedPolicy, type TokenCheck } from "../src";
import { RESTRICTIONS } from "../src/restriction";

const BOARD = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const OTHER = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
const at = (board: string) => `https://boards.example.com/boards/${board}`;
const ALICE: StaticToken = { agent: "alice", sha256: await hashToken("tok-alice") };
const BOB: StaticToken = { agent: "bob", sha256: await hashToken("tok-bob") };

/** A row that lets every token send messages to bob. */
const WILDCARD = { subject: "*", action: "send:message", resource: "bob" };
const text = (...edges: object[]) => JSON.stringify({ edges });
const edge = (subject: string, resource = "bob") => ({ subject, action: "send:message", resource });

describe("staticTokens over a function", () => {
  test("each check asks once, and the list that comes decides", async () => {
    let list = [ALICE, BOB];
    let asked = 0;
    const check = staticTokens(() => (asked++, list));
    expect(asked).toBe(0);
    expect(await check("tok-alice")).toEqual({ agent: "alice" });
    expect(asked).toBe(1);
    list = [BOB];
    expect(await check("tok-alice")).toBeUndefined();
    expect(await check("tok-bob")).toEqual({ agent: "bob" });
    expect(asked).toBe(3);
  });

  test("an empty token is refused without asking", async () => {
    let asked = 0;
    const check = staticTokens(async () => (asked++, [ALICE]));
    expect(await check("")).toBeUndefined();
    expect(await check(undefined as unknown as string)).toBeUndefined();
    expect(asked).toBe(0);
  });

  test("a list that fails lets nobody in, and an empty one refuses everyone", async () => {
    const using = (give: () => unknown) => staticTokens(give as () => StaticToken[]);
    const down = new Error("down");
    const thrown = (check: TokenCheck) => check("tok-alice").then(() => "answered", (e: unknown) => e);
    expect(await thrown(using(() => { throw down; }))).toBe(down);
    expect(await thrown(using(async () => { throw down; }))).toBe(down);
    for (const bad of [null, undefined, {}, "[]", [{ ...ALICE, board: BOARD }], [ALICE, ALICE]]) {
      const check = using(async () => bad);
      expect(await thrown(check), Bun.inspect(bad)).toBeInstanceOf(TypeError);
      await expect(resourceValidator(check)(at(BOARD), "tok-alice")).rejects.toThrow(TypeError);
    }
    // The store has no list: loadTokens refuses the empty text.
    expect(await thrown(using(() => loadTokens("")))).toBeInstanceOf(SyntaxError);
    expect(await using(() => [])("tok-alice")).toBeUndefined();
  });

  test("a function that gives nothing in 5 seconds rejects", async () => {
    const start = performance.now();
    await expect(staticTokens(() => new Promise(() => {}))("tok-alice")).rejects.toThrow(
      new Error("staticTokens: the function gave no list within 5 seconds"),
    );
    expect(performance.now() - start).toBeGreaterThan(4_900);
  }, 20_000);

  test("an entry that expires while the function runs is refused", async () => {
    const now = 1_797_000_000_000;
    const list = [{ ...ALICE, expires_at: now + 1_000 }];
    const after = async (ms: number) => {
      try {
        setSystemTime(now);
        return await staticTokens(async () => (setSystemTime(now + ms), list))("tok-alice");
      } finally {
        setSystemTime();
      }
    };
    expect(await after(999)).toEqual({ agent: "alice", expiresAt: (now + 1_000) / 1_000 });
    expect(await after(1_000)).toBeUndefined();
  });

  test("an entry's boards hold as in a fixed list, and the answer has no standing", async () => {
    const check = staticTokens(() => [{ ...ALICE, boards: [BOARD] }]);
    expect(await check("tok-alice", at(BOARD))).toEqual({ agent: "alice" });
    expect(await check("tok-alice", at(OTHER))).toBeUndefined();
    expect(await check("tok-alice")).toBeUndefined();
  });

  test("whether its tokens are bound to boards is not known, and a subject * row says so", () => {
    const check = staticTokens(() => []);
    expect(boardRestricted(check)).toBeUndefined();
    const warned = (tokens: TokenCheck) => {
      const heard: string[] = [];
      const config = { edges: [WILDCARD] };
      const warn = (message: string) => void heard.push(message);
      for (let i = 0; i < 2; i++) standalonePolicy(config, { tokens, warn });
      return heard;
    };
    const asks = warned(check);
    expect(asks).toHaveLength(1);
    expect(asks[0]).toContain("the token check asks a function for its list, so whether its tokens are restricted to one board is not known here");
    expect(warned(async () => "alice")).toEqual([expect.stringContaining("the token check was not built by staticTokens, liveTokens or jwtTokens")]);
  });
});

describe("storedPolicy", () => {
  const read = () => null;

  test("an option that takes the limits out of the config throws at the call", () => {
    for (const options of [{ admission: false }, { admit: () => undefined }] as PolicyOptions[]) {
      expect(() => storedPolicy(read, options)).toThrow(ConfigError);
    }
    expect(() => storedPolicy(read, { admission: false } as PolicyOptions)).toThrow("not taken by storedPolicy");
  });

  test("open gives a policy that replace changes, whole or not at all", () => {
    const { policy, replace } = storedPolicy(read, { hosted: true, now: () => 42 }).open(text(edge("alice")), BOARD);
    const allowed = () => [policy.edge("alice", "bob", "message"), policy.edge("carol", "bob", "message")];
    expect(allowed()).toEqual([true, false]);
    expect(policy.now()).toBe(42);
    expect(policy.admission).toBeDefined();
    expect(() => replace("not json")).toThrow(ConfigError);
    expect(() => replace(text(edge("carol"), { ...edge("carol"), action: "message" }))).toThrow(ConfigError);
    expect(allowed()).toEqual([true, false]);
    replace(text(edge("carol")));
    expect(allowed()).toEqual([false, true]);
    expect(() => storedPolicy(read).open("{}", BOARD)).toThrow(ConfigError);
  });

  test("maxAgeMs is passed on, and left out when not given", () => {
    expect(storedPolicy(read, { maxAgeMs: 0 }).maxAgeMs).toBe(0);
    expect(storedPolicy(read)).not.toHaveProperty("maxAgeMs");
    expect(storedPolicy(read).read).toBe(read);
  });

  test("each distinct warning is sent once, however often the config is opened", () => {
    const heard: string[] = [];
    const source = storedPolicy(read, { warn: (m) => heard.push(m) });
    source.open(text(WILDCARD), BOARD);
    source.open(text(WILDCARD), OTHER);
    expect(heard).toEqual([expect.stringContaining('edges[0] has subject "*"')]);
    source.open(text(edge("alice"), WILDCARD), BOARD);
    expect(heard).toHaveLength(2);
  });

  test("a warn that throws does not make a good config look refused", () => {
    const source = storedPolicy(read, { warn: () => { throw new Error("sink down"); } });
    const { policy } = source.open(text(WILDCARD), BOARD);
    expect(policy.edge("alice", "bob", "message")).toBe(true);
  });

  test("a live token list hears of the rows that the boards have now, not of those they had", () => {
    const heard: string[] = [];
    const tokens = liveTokens([], { warn: (m) => heard.push(m) });
    const source = storedPolicy(read, { tokens: tokens.check, warn: () => {} });
    /** Does a new list warn, whose tokens count on every board? */
    const warns = () => {
      const before = heard.length;
      tokens.replace([ALICE]);
      tokens.replace([]);
      return heard.length > before;
    };
    source.open(text(edge("alice")), BOARD);
    expect(warns()).toBe(false);
    const other = source.open(text(WILDCARD), OTHER);
    source.open(text(WILDCARD), BOARD);
    expect(warns()).toBe(true);
    // The object of a board can go without a word, and the board opens again later.
    source.open(text(edge("alice")), BOARD);
    expect(warns()).toBe(true);
    expect(() => other.replace("not json")).toThrow(ConfigError);
    expect(warns()).toBe(true);
    other.replace(text(edge("alice")));
    expect(warns()).toBe(false);
    other.replace(text(WILDCARD));
    expect(warns()).toBe(true);
  });

  test("the token check keeps one function for all boards, however often they open", () => {
    const kept = new Set<() => boolean>();
    const check: TokenCheck = async () => undefined;
    RESTRICTIONS.set(check, { restricted: () => true, wildcard: (inForce) => void kept.add(inForce) });
    const source = storedPolicy(read, { tokens: check });
    for (let i = 0; i < 100; i++) source.open(text(WILDCARD), i % 2 === 0 ? BOARD : OTHER);
    expect(kept.size).toBe(1);
  });

  test("whoami lists the edges of the document in force, also for a host that copies the policy", () => {
    const { policy, replace } = storedPolicy(() => null, { hosted: true }).open(text(edge("alice"), edge("carol")), BOARD);
    // A board object with a signer spreads the policy.
    const copy = { ...policy, sign: () => new Uint8Array(64) };
    const row = (resource: string) => ({ action: "send:message", resource });
    expect(copy.edge.list?.("alice")).toEqual({ edges: [row("bob")], complete: true });
    replace(text(edge("alice", "dave")));
    expect(() => replace("not json")).toThrow(ConfigError);
    expect(copy.edge.list?.("alice")).toEqual({ edges: [row("dave")], complete: true });
    expect(copy.edge.list?.("carol")).toEqual({ edges: [], complete: true });
  });
});
