// The Bun host's side of federation (THE-1929): BoardHost.forward and
// query with peer policy, check 7 at the host, and the loopback endpoint
// the home machine's daemon calls. Needs the release wasm build (see
// smoke.test.ts).

import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { createSealKey } from "../src/seal";
import { chmodSync, existsSync, fstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../src/bun";
import {
  EVENTS_PATH,
  FEDERATION_PATH,
  federationHandler,
  federationSecret,
  lineMac,
  MAX_NONCES,
  REQUEST_WINDOW_MS,
  requestMac,
  RESPONSE_MAC_HEADER,
  responseMac,
  serveFederation,
} from "../src/federation-endpoint";
import { Admission, DEFAULT_LIMITS } from "../src/admission";
import { BoardHost, BoardRefused, type HostOptions, ulid } from "../src/host";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const keyId = (fill: number) => `ed25519:${Buffer.alloc(32, fill).toString("base64url")}`;
const LAPTOP = keyId(1);
const STRANGER = keyId(2);
const SECRET = "s".repeat(40);
const at = (name: string) => (board: string) => `https://${name}.test/boards/${board}`;

/** Peer policy: LAPTOP speaks for alice and bob, nobody else for anyone. */
const peers = new Set([`${LAPTOP} alice`, `${LAPTOP} bob`]);
const calls: [string, string][] = [];

function policy(): Policy {
  return {
    now: () => Date.now(),
    edge: (s, r, a) => (s === "alice" && r === "bob" && a === "message") || r === "@board",
    admit: () => undefined,
    approve: () => ({ approval: "allow" }),
    peer: (m, a) => {
      calls.push([m, a]);
      return peers.has(`${m} ${a}`);
    },
  };
}

const dirs: string[] = [];
const hosts: BoardHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  calls.length = 0;
});

async function start(more: Partial<HostOptions> = {}): Promise<BoardHost> {
  const dir = mkdtempSync(join(tmpdir(), "caravanserai-fed-"));
  dirs.push(dir);
  const host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy, locator: at("home"), warn: () => {}, ...more });
  hosts.push(host);
  return host;
}

const env = (board: string, id: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, board, message_id: id, kind: "message", recipient: "bob", payload: { text: id }, ...extra });

describe.skipIf(!present)("federation at the Bun host", () => {
  test("forward runs the write path for an agent peer policy allows", async () => {
    const host = await start();
    const { board } = await host.create();
    expect(await host.forward(LAPTOP, "alice", env(board, "m1"))).toHaveProperty("ok.seq", 1);
    expect(calls).toEqual([[LAPTOP, "alice"]]);
    // The same envelope again is a duplicate, with the stored receipt.
    expect(await host.forward(LAPTOP, "alice", env(board, "m1"))).toHaveProperty("duplicate");
    expect(await host.inbox(board, "bob")).toHaveProperty("ok.items.length", 1);
    // Forwarded writes are counted as their own op.
    const exposition = host.metrics.metrics();
    expect(exposition).toContain('caravanserai_writes_total{op="forward",outcome="committed"} 1');
    expect(exposition).toContain('caravanserai_writes_total{op="forward",outcome="duplicate"} 1');
  });

  test("conformance 19: a machine peer policy does not allow is refused before the duplicate check", async () => {
    const host = await start();
    const { board } = await host.create();
    const stored = await host.forward(LAPTOP, "alice", env(board, "m1"));
    expect(stored).toHaveProperty("ok");
    // Replaying a stored envelope from another machine, or for an agent the
    // machine does not run, collects no receipt.
    expect(await host.forward(STRANGER, "alice", env(board, "m1"))).toMatchObject({ error: "unauthenticated" });
    expect(await host.forward(LAPTOP, "carol", env(board, "m1", { sender: "carol" }))).toMatchObject({ error: "unauthenticated" });
    expect(await host.query(board, STRANGER, "bob", "inbox")).toMatchObject({ error: "unauthenticated" });
    // A malformed machine key is denied without asking the policy.
    calls.length = 0;
    expect(await host.forward("laptop", "alice", env(board, "m2"))).toMatchObject({ error: "unauthenticated" });
    expect(calls).toEqual([]);
  });

  test("query answers inbox, ack, ready, get_card, list_cards and whoami for an allowed machine", async () => {
    const host = await start();
    const { board } = await host.create();
    await host.forward(LAPTOP, "alice", env(board, "m1"));
    const inbox = (await host.query(board, LAPTOP, "bob", "inbox", { limit: 5 })) as { ok: { epoch: string; items: unknown[] } };
    expect(inbox.ok.items).toHaveLength(1);
    expect(await host.query(board, LAPTOP, "bob", "ack", { epoch: inbox.ok.epoch, through: 1 })).toEqual({
      ok: { epoch: inbox.ok.epoch, cursor: 1 },
    });
    expect(await host.query(board, LAPTOP, "bob", "inbox")).toHaveProperty("ok.items.length", 0);
    expect(await host.query(board, LAPTOP, "bob", "ready")).toEqual({ ok: { cards: [] } });
    expect(await host.query(board, LAPTOP, "bob", "get_card", { card_id: "T1" })).toMatchObject({ error: "unknown_card", status: 404 });
    expect(await host.query(board, LAPTOP, "bob", "get_card")).toMatchObject({ error: "bad_request", details: { path: "card_id" } });
    expect(await host.query(board, LAPTOP, "bob", "get_card", { card_id: "T1", board })).toMatchObject({ error: "bad_request" });
    expect(await host.query(board, LAPTOP, "bob", "list_cards", { role: "holder" })).toEqual({ ok: { cards: [] } });
    for (const [path, value] of [["role", 5], ["state", null], ["after", 1], ["limit", "5"], ["agent", "alice"]] as const) {
      expect(await host.query(board, LAPTOP, "bob", "list_cards", { [path]: value })).toMatchObject({ error: "bad_request", details: { path } });
    }
    expect(await host.query(board, LAPTOP, "bob", "whoami")).toEqual({ ok: { agent: "bob", board, inbox: { cursor: 1, waiting: 0 }, edges: [], complete: false } });
    expect(await host.query(board, LAPTOP, "bob", "whoami", { agent: "alice" })).toMatchObject({ error: "bad_request", details: { path: "agent" } });
    expect(await host.query(board, LAPTOP, "bob", "inbox", { nope: 1 })).toMatchObject({ error: "bad_request" });
    expect(await host.query(board, LAPTOP, "bob", "home")).toMatchObject({ error: "bad_request" });
  });

  test("check 7 at the host: an unknown board is refused, a moved one answers moved before peer policy", async () => {
    const host = await start();
    const stranger = ulid();
    expect(await host.forward(LAPTOP, "alice", env(stranger, "m1"))).toMatchObject({ error: "wrong_board" });
    expect(await host.query(stranger, LAPTOP, "bob", "inbox")).toMatchObject({ error: "wrong_board" });

    const { board } = await host.create();
    await host.home(board);
    await host.move(board, at("next")(board), (await createSealKey()).publicKey);
    calls.length = 0;
    const moved = { error: "moved", details: { home: at("next")(board) } };
    expect(await host.forward(STRANGER, "alice", env(board, "m1"))).toMatchObject(moved);
    expect(await host.query(board, STRANGER, "bob", "inbox")).toMatchObject(moved);
    expect(calls).toEqual([]);
  });

  test("a tool the board does not have is refused after moved and peer policy", async () => {
    const host = await start();
    const { board } = await host.create();
    const denied = await host.query(board, STRANGER, "bob", "inbox");
    expect(denied).toMatchObject({ error: "unauthenticated" });
    // A later version's tool, and those of this one that no query runs.
    for (const tool of ["later_tool", "send", "home"]) {
      expect(await host.query(board, LAPTOP, "bob", tool, { limit: 1 })).toMatchObject({ error: "bad_request", details: { path: "tool" } });
      expect(await host.query(board, STRANGER, "bob", tool, { limit: 1 })).toEqual(denied);
    }
    await host.home(board);
    await host.move(board, at("next")(board), (await createSealKey()).publicKey);
    for (const machine of [LAPTOP, STRANGER]) {
      expect(await host.query(board, machine, "bob", "later_tool")).toMatchObject({ error: "moved", details: { home: at("next")(board) } });
    }
  });

  test("conformance 22: a peer policy change takes effect between two writes", async () => {
    const host = await start();
    const { board } = await host.create();
    expect(await host.forward(LAPTOP, "alice", env(board, "m1"))).toHaveProperty("ok");
    peers.delete(`${LAPTOP} alice`);
    try {
      expect(await host.forward(LAPTOP, "alice", env(board, "m2"))).toMatchObject({ error: "unauthenticated" });
      // What it forwarded before stays: bob still has it.
      expect(await host.inbox(board, "bob")).toHaveProperty("ok.items.length", 1);
    } finally {
      peers.add(`${LAPTOP} alice`);
    }
  });

  test("a denied machine spends none of the agent's read budget", async () => {
    // One read per agent, refilled only after a long wait.
    const host = await start({
      policy: () => {
        const admission = new Admission({ ...DEFAULT_LIMITS, readsPerAgent: { perSecond: 0.001, burst: 1 } }, Date.now);
        return { ...policy(), admit: (r) => admission.admit(r), admission };
      },
    });
    const { board } = await host.create();
    for (let i = 0; i < 3; i++) {
      expect(await host.query(board, STRANGER, "bob", "inbox")).toMatchObject({ error: "unauthenticated" });
      expect(await host.query(board, STRANGER, "bob", "ready")).toMatchObject({ error: "unauthenticated" });
    }
    // bob's one read is still there for the machine that runs bob.
    expect(await host.query(board, LAPTOP, "bob", "inbox")).toHaveProperty("ok");
    expect(await host.query(board, LAPTOP, "bob", "inbox")).toMatchObject({ error: "rate_limited" });
    // A call for a tool the board does not have counts as a read too, as one
    // with a wrong argument does.
    expect(await host.query(board, LAPTOP, "bob", "later_tool")).toMatchObject({ error: "rate_limited" });
    expect(await host.query(board, LAPTOP, "alice", "later_tool")).toMatchObject({ error: "bad_request" });
    expect(await host.query(board, LAPTOP, "alice", "inbox")).toMatchObject({ error: "rate_limited" });
  });

  test("a host whose policy has no peer denies every federated call", async () => {
    const host = await start({ policy: () => ({ ...policy(), peer: undefined }) });
    const { board } = await host.create();
    expect(await host.forward(LAPTOP, "alice", env(board, "m1"))).toMatchObject({ error: "unauthenticated" });
  });

  test("a throwing peer policy fails closed as a host error, not unauthenticated", async () => {
    const host = await start({
      policy: () => ({
        ...policy(),
        peer: () => {
          throw new Error("policy store down");
        },
      }),
    });
    const { board } = await host.create();
    // A policy that fails without deciding is the host's failure (as for a
    // token check, section 14): the write rolls back and nothing is stored.
    expect(await host.forward(LAPTOP, "alice", env(board, "m1"))).toEqual({ host_error: "policy store down" });
    expect(await host.inbox(board, "bob")).toHaveProperty("ok.items.length", 0);
  });
});

const nonce = () => randomBytes(16).toString("hex");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** The daemon's Authorization header for one request (crates/daemon src/federation/link.rs). */
function authorization(method: string, path: string, body = "", n = nonce(), time = Date.now()): string {
  return `Caravanserai ${time}.${n}.${sha(body)}.${requestMac(SECRET, method, path, String(time), n, sha(body))}`;
}

test("the MACs of the link are the daemon's", () => {
  // crates/daemon src/federation/link.rs reads the same values.
  const v = JSON.parse(readFileSync(new URL("./link-macs.json", import.meta.url), "utf8"));
  expect(v.path).toBe(FEDERATION_PATH);
  expect(sha(v.body)).toBe(v.bodyHash);
  expect(requestMac(v.secret, v.method, v.path, String(v.time), v.nonce, v.bodyHash)).toBe(v.requestMac);
  expect(responseMac(v.secret, v.nonce, v.status, v.answer)).toBe(v.responseMac);
  expect(lineMac(v.secret, v.nonce, v.line, v.answer)).toBe(v.lineMac);
});

describe.skipIf(!present)("federation endpoint", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return new Request(`http://127.0.0.1${FEDERATION_PATH}`, {
      method: "POST",
      headers: { authorization: authorization("POST", FEDERATION_PATH, text), "content-type": "application/json", ...headers },
      body: text,
    });
  };

  test("refuses a short secret and a bind that is not loopback", async () => {
    const host = await start();
    expect(() => federationHandler({ host, secret: "short" })).toThrow(/at least 32/);
    expect(() => federationHandler({ host, secret: `${SECRET} x` })).toThrow(/whitespace/);
    expect(() => federationHandler({ host, secret: SECRET, bind: "0.0.0.0" })).toThrow(/loopback/);
  });

  test("serves forward, query and home, and refuses without the secret or from a foreign Host", async () => {
    const host = await start();
    const { board } = await host.create();
    const handle = federationHandler({ host, secret: SECRET });

    const fwd = await handle(post({ op: "forward", machine: LAPTOP, agent: "alice", envelope: env(board, "m1") }));
    expect(fwd.status).toBe(200);
    expect(await fwd.json()).toHaveProperty("ok.seq", 1);

    const q = await handle(post({ op: "query", board, machine: LAPTOP, agent: "bob", tool: "inbox", args: { limit: 1 } }));
    expect(await q.json()).toHaveProperty("ok.items.length", 1);

    const card = env(board, "c1", { kind: "card.create", recipient: "@board", card: { id: "T1" }, payload: { title: "T1", body: { n: 1 } } });
    expect(await host.forward(LAPTOP, "alice", card)).toHaveProperty("ok");
    const got = await handle(post({ op: "query", board, machine: LAPTOP, agent: "bob", tool: "get_card", args: { card_id: "T1" } }));
    expect(await got.json()).toEqual({
      ok: { id: "T1", state: "submitted", generation: 1, lease_epoch: 0, owner: "alice", title: "T1", body: { n: 1 }, prerequisites: [] },
    });
    // Which tools there are is the host's to say, once it has asked peer policy.
    const unknown = async (machine: string) => {
      const res = await handle(post({ op: "query", board, machine, agent: "bob", tool: "later_tool", args: {} }));
      return [res.status, await res.json()];
    };
    expect(await unknown(LAPTOP)).toMatchObject([200, { error: "bad_request", details: { path: "tool" } }]);
    expect(await unknown(STRANGER)).toMatchObject([200, { error: "unauthenticated" }]);

    const denied = await handle(post({ op: "query", board, machine: STRANGER, agent: "bob", tool: "inbox" }));
    expect(denied.status).toBe(200);
    expect(await denied.json()).toMatchObject({ error: "unauthenticated" });

    const home = (await (await handle(post({ op: "home", board }))).json()) as { ok: { record: string } };
    expect(JSON.parse(home.ok.record)).toMatchObject({ board, home: at("home")(board) });
    expect(await (await handle(post({ op: "home", board: ulid() }))).json()).toMatchObject({ error: "wrong_board" });

    expect((await handle(post({ op: "forward" }, { authorization: `Bearer ${SECRET}` }))).status).toBe(401);
    expect((await handle(post({ op: "forward" }, { authorization: "" }))).status).toBe(401);
    expect((await handle(post({ op: "home", board }, { host: "evil.example" }))).status).toBe(403);
    expect((await handle(new Request(`http://127.0.0.1${FEDERATION_PATH}`))).status).toBe(405);
    expect((await handle(new Request("http://127.0.0.1/mcp", { method: "POST" }))).status).toBe(404);
  });

  test("takes a request once, near its own time, and as it was signed", async () => {
    const host = await start();
    const { board } = await host.create();
    let clock = Date.now();
    const handle = federationHandler({ host, secret: SECRET }, () => clock);
    const text = JSON.stringify({ op: "home", board });
    const send = async (auth: string, body = text) => (await handle(post(body, { authorization: auth }))).status;
    const at = (time: number) => authorization("POST", FEDERATION_PATH, text, nonce(), time);

    const first = at(clock);
    expect(await send(first)).toBe(200);
    expect(await send(first)).toBe(401);
    // Still remembered at the end of its window, and too old after it.
    clock += REQUEST_WINDOW_MS;
    expect(await send(first)).toBe(401);
    clock += 1;
    expect(await send(first)).toBe(401);
    expect(await send(at(clock - REQUEST_WINDOW_MS - 1))).toBe(401);
    expect(await send(at(clock + REQUEST_WINDOW_MS + 1))).toBe(401);
    expect(await send(at(clock - REQUEST_WINDOW_MS + 1))).toBe(200);
    expect(await send(at(clock + REQUEST_WINDOW_MS))).toBe(200);

    // Signed for another path, method or body, or with another secret.
    expect(await send(authorization("POST", EVENTS_PATH, text, nonce(), clock))).toBe(401);
    expect(await send(authorization("GET", FEDERATION_PATH, text, nonce(), clock))).toBe(401);
    expect(await send(at(clock), JSON.stringify({ op: "home", board: ulid() }))).toBe(401);
    const n = nonce();
    const forged = requestMac("t".repeat(40), "POST", FEDERATION_PATH, String(clock), n, sha(text));
    expect(await send(`Caravanserai ${clock}.${n}.${sha(text)}.${forged}`)).toBe(401);
  });

  test("a host that just started takes nothing dated before it did", async () => {
    const host = await start();
    const { board } = await host.create();
    const clock = Date.now();
    const text = JSON.stringify({ op: "home", board });
    const auth = authorization("POST", FEDERATION_PATH, text, nonce(), clock - 1);
    // An earlier host took it; this one no longer has the nonce.
    const earlier = federationHandler({ host, secret: SECRET }, () => clock - 1);
    expect((await earlier(post(text, { authorization: auth }))).status).toBe(200);
    const handle = federationHandler({ host, secret: SECRET }, () => clock);
    expect((await handle(post(text, { authorization: auth }))).status).toBe(401);
  });

  test("remembers a bounded number of requests, and none that do not verify", async () => {
    const host = await start();
    let clock = Date.now();
    const handle = federationHandler({ host, secret: SECRET }, () => clock);
    // Refused for its size after its header was checked, so no body is read.
    const status = async (auth: string) => (await handle(post("", { authorization: auth, "content-length": "9999999" }))).status;
    const sign = () => authorization("POST", FEDERATION_PATH, "", nonce(), clock);
    // The last digit of the MAC is changed, so that it is never the right one.
    for (let i = 0; i < 100; i++) expect(await status(sign().replace(/.$/, (c) => (c === "0" ? "1" : "0")))).toBe(401);
    for (let i = 0; i < MAX_NONCES; i++) {
      const got = await status(sign());
      if (got !== 413) throw new Error(`request ${i}: ${got}`);
    }
    expect(await status(sign())).toBe(401);
    clock += REQUEST_WINDOW_MS + 1;
    expect(await status(sign())).toBe(413);
  }, 60_000);

  test("forgets requests again after the clock is set back, and none it would still take", async () => {
    const host = await start();
    const hour = 3_600_000;
    const right = Date.now();
    let clock = right + hour;
    const handle = federationHandler({ host, secret: SECRET }, () => clock);
    const status = async (auth: string) => (await handle(post("", { authorization: auth, "content-length": "9999999" }))).status;
    const sign = () => authorization("POST", FEDERATION_PATH, "", nonce(), clock);
    // The clock is an hour fast, a full table's worth of requests come, and it is put right.
    const fast = sign();
    expect(await status(fast)).toBe(413);
    for (let i = 1; i < MAX_NONCES; i++) await status(sign());
    expect(await status(sign())).toBe(401);
    clock = right;
    // More requests than the table holds, over longer than they are remembered.
    for (let i = 0; i < 1.2 * MAX_NONCES; i++) {
      clock = right + Math.floor(i / 2);
      const got = await status(sign());
      if (got !== 413) throw new Error(`request ${i}: ${got}`);
    }
    // A second step back, over the first: the same.
    clock = right - hour;
    for (let i = 0; i < 1.2 * MAX_NONCES; i++) {
      clock = right - hour + Math.floor(i / 2);
      const got = await status(sign());
      if (got !== 413) throw new Error(`request ${i}, second time: ${got}`);
    }
    // When the clock gets there again, the first request is still known.
    clock = right + hour;
    expect(await status(fast)).toBe(401);
    expect(await status(sign())).toBe(413);
  }, 120_000);

  test("signs every answer to an authenticated request, and no other", async () => {
    const host = await start();
    const { board } = await host.create();
    const handle = federationHandler({ host, secret: SECRET });
    for (const [body, status] of [
      [JSON.stringify({ op: "home", board }), 200],
      ["{oops", 400],
      ["x".repeat(2 * 393_216 + 4_097), 413],
    ] as const) {
      const n = nonce();
      const res = await handle(post(body, { authorization: authorization("POST", FEDERATION_PATH, body, n) }));
      expect(res.status).toBe(status);
      expect(res.headers.get(RESPONSE_MAC_HEADER)).toBe(responseMac(SECRET, n, status, await res.text()));
    }
    const refused = await handle(post("{}", { authorization: "nope" }));
    expect(refused.headers.get(RESPONSE_MAC_HEADER)).toBeNull();
  });

  test("checks the request: plain JSON, a known op, the envelope as text", async () => {
    const host = await start();
    const { board } = await host.create();
    const handle = federationHandler({ host, secret: SECRET });
    const status = async (body: unknown) => {
      const r = await handle(post(body));
      return [r.status, ((await r.json()) as { error?: string }).error];
    };
    expect(await status(`{"op":"home","op":"home","board":"${board}"}`)).toEqual([400, "not_plain_json"]);
    expect(await status({ op: "drop", machine: LAPTOP, agent: "alice" })).toEqual([400, "bad_request"]);
    expect(await status({ op: "forward", machine: LAPTOP, agent: "alice", envelope: { v: 1 } })).toEqual([400, "bad_request"]);
    expect(await status({ op: "query", board, machine: LAPTOP, agent: "bob", tool: 7 })).toEqual([400, "bad_request"]);
    expect(await status({ op: "query", board, machine: LAPTOP, agent: "bob", tool: "inbox", args: [] })).toEqual([400, "bad_request"]);
    const big = await handle(post("x".repeat(2 * 393_216 + 4_097)));
    expect(big.status).toBe(413);
  });

  test("a host failure is answered with a fixed message, and its text goes to onError", async () => {
    const down = () => {
      throw new Error("policy store down at /srv/policy.db");
    };
    const host = await start({ policy: () => ({ ...policy(), peer: down }) });
    const { board } = await host.create();
    const seen: [string, string][] = [];
    const handle = federationHandler({ host, secret: SECRET, onError: (e, during) => seen.push([during, (e as Error).message]) });
    const requests = {
      forward: { op: "forward", machine: LAPTOP, agent: "alice", envelope: env(board, "m1") },
      query: { op: "query", board, machine: LAPTOP, agent: "bob", tool: "inbox" },
    };
    for (const [op, request] of Object.entries(requests)) {
      const res = await handle(post(request));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ host_error: "the board is unavailable" });
      expect(seen.splice(0)).toEqual([[op, "policy store down at /srv/policy.db"]]);
    }
  });

  test("a host that throws, or refuses with a host error, is answered the same way", async () => {
    const board = ulid();
    const text = "disk I/O error at /srv/boards/x.sqlite";
    const fail = async () => {
      throw new Error(text);
    };
    const refuse = async () => {
      throw new BoardRefused("home record", { host_error: text });
    };
    const requests = [
      { op: "forward", machine: LAPTOP, agent: "alice", envelope: env(board, "m1") },
      { op: "query", board, machine: LAPTOP, agent: "bob", tool: "inbox" },
      { op: "home", board },
    ];
    for (const home of [fail, refuse]) {
      const seen: [string, string][] = [];
      const onError = (e: unknown, during: string) => {
        seen.push([during, (e as Error).message]);
        // A broken reporter changes no answer.
        throw new Error("reporter down");
      };
      const handle = federationHandler({ host: { forward: fail, query: fail, home, subscribe: () => () => {} }, secret: SECRET, onError });
      for (const request of requests) {
        const res = await handle(post(request));
        expect([res.status, await res.json()]).toEqual([200, { host_error: "the board is unavailable" }]);
      }
      expect(seen).toEqual(requests.map((r) => [r.op, text]));
    }
  });

  test("a committed forward keeps its receipt when a cascade fails, without the failure's text", async () => {
    const failed = { ok: { receipt: "{}" }, cascade_error: { host_error: "disk I/O error at /srv/boards/x.sqlite" } };
    const none = async () => ({});
    const seen: string[] = [];
    const handle = federationHandler({
      host: { forward: async () => failed, query: none, home: async () => "", subscribe: () => () => {} },
      secret: SECRET,
      onError: (e) => seen.push((e as Error).message),
    });
    const res = await handle(post({ op: "forward", machine: LAPTOP, agent: "alice", envelope: env(ulid(), "m1") }));
    expect(await res.json()).toEqual({ ok: { receipt: "{}" }, cascade_error: { host_error: "the board is unavailable" } });
    expect(seen).toEqual(["disk I/O error at /srv/boards/x.sqlite"]);
  });

  test("serveFederation listens on loopback and answers over HTTP", async () => {
    const host = await start();
    const { board } = await host.create();
    const server = serveFederation({ host, secret: SECRET });
    try {
      const body = JSON.stringify({ op: "forward", machine: LAPTOP, agent: "alice", envelope: env(board, "m1") });
      const r = await fetch(`http://127.0.0.1:${server.port}${FEDERATION_PATH}`, {
        method: "POST",
        headers: { authorization: authorization("POST", FEDERATION_PATH, body) },
        body,
      });
      expect(await r.json()).toHaveProperty("ok.seq", 1);
    } finally {
      server.stop(true);
    }
  });

  test("streams the host's wake events as numbered, signed JSON lines", async () => {
    const host = await start();
    const { board } = await host.create();
    const handle = federationHandler({ host, secret: SECRET });
    const n = nonce();
    const get = (headers: Record<string, string> = {}) =>
      handle(new Request(`http://127.0.0.1${EVENTS_PATH}`, { headers: { authorization: authorization("GET", EVENTS_PATH, "", n), ...headers } }));
    expect((await get({ authorization: `Bearer ${SECRET}` })).status).toBe(401);
    expect((await handle(new Request(`http://127.0.0.1${EVENTS_PATH}`, { method: "POST" }))).status).toBe(405);

    const res = await get();
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    expect(text).toBe(`${lineMac(SECRET, n, 0, "")} \n`);
    await host.forward(LAPTOP, "alice", env(board, "m1"));
    while (!text.includes("}")) text += decoder.decode((await reader.read()).value);
    const [mac, line] = [text.split("\n")[1]!.slice(0, 64), text.split("\n")[1]!.slice(65)];
    expect(mac).toBe(lineMac(SECRET, n, 1, line));
    expect(JSON.parse(line)).toMatchObject({ v: 1, board, recipient: "bob", dseq: 1, seq: 1, kind: "message" });
    await reader.cancel();
  });

  test("federationSecret creates 32 random bytes once, owner-only, and reads them after", () => {
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-fed-"));
    dirs.push(dir);
    const file = join(dir, "federation.secret");
    const first = federationSecret(file);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(federationSecret(file)).toBe(first);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test.skipIf(process.platform === "win32")("federationSecret makes a file other users can read private, or refuses it", () => {
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-fed-"));
    dirs.push(dir);
    const file = join(dir, "federation.secret");
    const secret = federationSecret(file);
    for (const mode of [0o644, 0o640, 0o622]) {
      chmodSync(file, mode);
      expect(federationSecret(file)).toBe(secret);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    // One that is private already stays as it is.
    chmodSync(file, 0o400);
    expect(federationSecret(file)).toBe(secret);
    expect(statSync(file).mode & 0o777).toBe(0o400);
    // Another user's file cannot be made private.
    if (process.geteuid?.() !== 0) expect(() => federationSecret("/etc/passwd")).toThrow("another user owns it");
  });

  test.skipIf(process.platform === "win32")("federationSecret makes no file where the file system keeps no modes", () => {
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-fed-"));
    dirs.push(dir);
    const file = join(dir, "federation.secret");
    // Every file is open to all, and a change of mode does nothing.
    const sizes: number[] = [];
    const modes = {
      stat: (fd: number) => {
        const { size, uid } = fstatSync(fd);
        sizes.push(size);
        return { mode: 0o100777, uid };
      },
      chmod: () => {},
    };
    // The first start says so, and so does the next.
    for (let start = 0; start < 2; start++) {
      expect(() => federationSecret(file, modes)).toThrow("the file system keeps no modes");
      expect(readdirSync(dir)).toEqual([]);
    }
    // No secret was in the file when its mode was looked at.
    expect(sizes).toEqual([0, 0, 0, 0]);
    expect(federationSecret(file)).toMatch(/^[0-9a-f]{64}$/);
  });
});
