// The Bun host's side of federation (THE-1929): BoardHost.forward and
// query with peer policy, check 7 at the host, and the loopback endpoint
// the home machine's daemon calls. Needs the release wasm build (see
// smoke.test.ts).

import { afterEach, describe, expect, test } from "bun:test";
import { createSealKey } from "../src/seal";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../src/bun";
import { EVENTS_PATH, FEDERATION_PATH, federationHandler, federationSecret, serveFederation } from "../src/federation-endpoint";
import { Admission, DEFAULT_LIMITS } from "../src/admission";
import { BoardHost, type HostOptions, ulid } from "../src/host";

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

  test("query answers inbox, ack and ready for an allowed machine", async () => {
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

describe.skipIf(!present)("federation endpoint", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    new Request(`http://127.0.0.1${FEDERATION_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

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

    const denied = await handle(post({ op: "query", board, machine: STRANGER, agent: "bob", tool: "inbox" }));
    expect(denied.status).toBe(200);
    expect(await denied.json()).toMatchObject({ error: "unauthenticated" });

    const home = (await (await handle(post({ op: "home", board }))).json()) as { ok: { record: string } };
    expect(JSON.parse(home.ok.record)).toMatchObject({ board, home: at("home")(board) });
    expect(await (await handle(post({ op: "home", board: ulid() }))).json()).toMatchObject({ error: "wrong_board" });

    expect((await handle(post({ op: "forward" }, { authorization: "Bearer wrong" }))).status).toBe(401);
    expect((await handle(post({ op: "forward" }, { authorization: "" }))).status).toBe(401);
    expect((await handle(post({ op: "home", board }, { host: "evil.example" }))).status).toBe(403);
    expect((await handle(new Request(`http://127.0.0.1${FEDERATION_PATH}`))).status).toBe(405);
    expect((await handle(new Request("http://127.0.0.1/mcp", { method: "POST" }))).status).toBe(404);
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
    expect(await status({ op: "query", board, machine: LAPTOP, agent: "bob", tool: "home" })).toEqual([400, "bad_request"]);
    expect(await status({ op: "query", board, machine: LAPTOP, agent: "bob", tool: "inbox", args: [] })).toEqual([400, "bad_request"]);
    const big = await handle(post("x".repeat(2 * 393_216 + 4_097)));
    expect(big.status).toBe(413);
  });

  test("serveFederation listens on loopback and answers over HTTP", async () => {
    const host = await start();
    const { board } = await host.create();
    const server = serveFederation({ host, secret: SECRET });
    try {
      const r = await fetch(`http://127.0.0.1:${server.port}${FEDERATION_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({ op: "forward", machine: LAPTOP, agent: "alice", envelope: env(board, "m1") }),
      });
      expect(await r.json()).toHaveProperty("ok.seq", 1);
    } finally {
      server.stop(true);
    }
  });

  test("streams the host's wake events as JSON lines, behind the secret", async () => {
    const host = await start();
    const { board } = await host.create();
    const handle = federationHandler({ host, secret: SECRET });
    const get = (headers: Record<string, string> = {}) =>
      handle(new Request(`http://127.0.0.1${EVENTS_PATH}`, { headers: { authorization: `Bearer ${SECRET}`, ...headers } }));
    expect((await get({ authorization: "Bearer wrong" })).status).toBe(401);
    expect((await handle(new Request(`http://127.0.0.1${EVENTS_PATH}`, { method: "POST" }))).status).toBe(405);

    const res = await get();
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    expect(text).toBe("\n");
    await host.forward(LAPTOP, "alice", env(board, "m1"));
    while (!text.includes("}")) text += decoder.decode((await reader.read()).value);
    const line = text.split("\n").find((l) => l.length > 0)!;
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
});
