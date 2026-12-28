// A policy replaced while it is in use: the warning about subject * rows, and
// a Bun host whose open boards follow each new config. The host part needs the
// release wasm build.

import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Admission, DEFAULT_LIMITS, HOSTED_LIMITS } from "@caravanserai/core/admission";
import { BoardHost, type HostOptions, type WakeSocket } from "@caravanserai/core/host";
import { ConfigError, edgePolicy, hashToken, livePolicy, liveTokens, loadConfig, type PolicyOptions, type StandaloneConfig, standalonePolicy, type StaticToken } from "../src";

type Json = Record<string, unknown>;

const BOARD_A = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const BOARD_B = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
const T0 = 1_797_000_000_000;
const machine = (n: number) => `ed25519:${Buffer.alloc(32, n).toString("base64url")}`;
const LAPTOP = machine(1);
const CAVE = machine(2);

/** Rows from words: `row("alice message bob")`. */
const row = (words: string) => {
  const [subject, action, resource] = words.split(" ") as [string, string, string];
  return { subject, action: `send:${action}`, resource };
};
const edges = (...rows: string[]) => ({ edges: rows.map(row) });

describe("livePolicy", () => {
  test("a policy handed out follows the config in force", () => {
    const live = livePolicy({ ...edges("alice message bob"), approval: { deny: ["cancel"] }, peers: [{ machine: LAPTOP, agents: ["alice"] }] }, { now: () => 42 });
    // Without its object: BoardHost gets the function alone.
    const { policy, replace } = live;
    const p = policy(BOARD_A);
    const seen = () => [p.edge("alice", "bob", "message"), p.edge("alice", "bob", "assign"), p.approve({ kind: "cancel" }).approval, p.approve({ kind: "assign" }).approval, p.peer?.(LAPTOP, "alice"), p.peer?.(CAVE, "bob"), p.admission.limits.wakeConnections];
    expect(seen()).toEqual([true, false, "deny", "allow", true, false, 4]);
    replace({ ...edges("alice assign bob"), approval: { deny: ["assign"] }, peers: [{ machine: CAVE, agents: ["bob"] }], limits: { wakeConnections: 1 } });
    expect(seen()).toEqual([false, true, "allow", "deny", false, true, 1]);
    // The whole one before is replaced, not added to.
    replace({ edges: [] });
    expect(seen()).toEqual([false, false, "allow", "allow", false, false, 4]);
    expect(p.now()).toBe(42);
  });

  test("the limits start from the defaults of the host kind, for each config", () => {
    const live = livePolicy({ edges: [], limits: { leaseMsMax: 1_000 } }, { hosted: true });
    const { admission } = live.policy(BOARD_A);
    expect(admission.limits).toEqual({ ...HOSTED_LIMITS, leaseMsMax: 1_000 });
    live.replace({ edges: [], limits: { createsPerHour: 5 } });
    expect(admission.limits).toEqual({ ...HOSTED_LIMITS, createsPerHour: 5 });
    expect(livePolicy({ edges: [] }).policy(BOARD_A).admission.limits).toEqual(DEFAULT_LIMITS);
  });

  test("each board has counts of its own, and keeps them when it is opened again", () => {
    const live = livePolicy({ edges: [], limits: { readsPerAgent: { perSecond: 0.001, burst: 1 } } }, { now: () => T0 });
    const a = live.policy(BOARD_A).admission;
    expect(a.read(BOARD_A, "bob")).toBeUndefined();
    expect(live.policy(BOARD_B).admission).not.toBe(a);
    expect(live.policy(BOARD_B).admission.read(BOARD_B, "bob")).toBeUndefined();
    expect(live.policy(BOARD_A).admission.read(BOARD_A, "bob")).toMatchObject({ limit: "reads_per_agent" });
  });

  test("a malformed first config throws, and changing an object later changes nothing", () => {
    expect(() => livePolicy({ edges: [row("a nope b")] })).toThrow(ConfigError);
    const config = edges("alice message bob");
    const live = livePolicy({ edges: [] });
    live.replace(config);
    config.edges.length = 0;
    expect(live.policy(BOARD_A).edge("alice", "bob", "message")).toBe(true);
  });

  test("an option that would take the limits out of the config is refused", () => {
    // Typed as standalonePolicy's options, so the compiler lets them through.
    const given: [string, PolicyOptions][] = [
      ["admission", { admission: new Admission({ ...DEFAULT_LIMITS, wakeConnections: 1 }) }],
      ["admission", { admission: false }],
      ["admit", { admit: () => undefined }],
    ];
    for (const [path, options] of given) {
      expect(() => livePolicy({ edges: [] }, options)).toThrow(expect.objectContaining({ name: "ConfigError", path }));
    }
    const unset: PolicyOptions = { admission: undefined, admit: undefined };
    expect(livePolicy({ edges: [] }, unset).policy(BOARD_A).admission.limits).toEqual(DEFAULT_LIMITS);
  });
});

describe("subject * rows (F-05)", () => {
  const plain = edges("alice message bob");
  const wildcard = edges("alice message bob", "* message bob");
  const entry = async (more: Partial<StaticToken> = {}) => ({ agent: "alice", sha256: await hashToken("ta"), ...more });

  function start(config: StandaloneConfig, tokens?: PolicyOptions["tokens"]) {
    const said: string[] = [];
    return { said, live: livePolicy(config, { tokens, warn: (m) => said.push(m) }) };
  }

  test("a config that brings such a row warns, each time it happens", async () => {
    const { said, live } = start(plain, liveTokens([await entry()]).check);
    expect(said).toEqual([]);
    live.replace(plain);
    expect(said).toEqual([]);
    live.replace(wildcard);
    expect(said).toEqual([expect.stringContaining('livePolicy: edges[1] has subject "*"')]);
    expect(said[0]).toContain("not restricted to one board");
    // The same row in another place: said already.
    live.replace(edges("* message bob", "carol message bob"));
    expect(said).toHaveLength(1);
    // One more such row.
    live.replace(edges("* message bob", "* assign bob"));
    expect(said).toEqual([expect.anything(), expect.stringContaining("edges[0], edges[1]")]);
    live.replace(plain);
    expect(said).toHaveLength(2);
    live.replace(wildcard);
    expect(said).toHaveLength(3);
  });

  test("the first config warns as standalonePolicy does, once for all boards", () => {
    const { said, live } = start(wildcard);
    live.policy(BOARD_A);
    live.policy(BOARD_B);
    expect(said).toEqual([expect.stringContaining("no token check was given to livePolicy")]);
  });

  test("board-restricted tokens make the row safe", async () => {
    const { said, live } = start(plain, liveTokens([await entry({ boards: [BOARD_A] })]).check);
    live.replace(wildcard);
    expect(said).toEqual([]);
  });

  test("a live token list hears of a row that came later, and of one that went", async () => {
    const heard: string[] = [];
    const tokens = liveTokens([await entry({ boards: [BOARD_A] })], { warn: (m) => heard.push(m) });
    const { said, live } = start(plain, tokens.check);
    const swap = async () => {
      tokens.replace([await entry({ boards: [BOARD_A] })]);
      tokens.replace([await entry()]);
    };
    await swap();
    expect(heard).toEqual([]);
    tokens.replace([await entry({ boards: [BOARD_A] })]);
    live.replace(wildcard);
    await swap();
    expect(heard).toEqual([expect.stringContaining('subject "*"')]);
    live.replace(plain);
    await swap();
    expect([heard.length, said]).toEqual([1, []]);
  });

  test("a sink that throws does not make the config look refused", () => {
    const live = livePolicy(plain, {
      warn: () => {
        throw new Error("no sink");
      },
    });
    live.replace(wildcard);
    expect(live.policy(BOARD_A).edge("dave", "bob", "message")).toBe(true);
  });
});

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("a Bun host on a live policy", () => {
  const cleanup: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  /** A host over `config`, on a clock the test moves. `opened` counts how often a board asked for its policy. */
  async function serve(config: StandaloneConfig, more: Partial<HostOptions> = {}) {
    const clock = { t: T0 };
    const live = livePolicy(config, { now: () => clock.t, warn: () => {} });
    const opened: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-live-policy-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const errors: unknown[] = [];
    const host = await BoardHost.start({
      dir,
      wasm: readFileSync(WASM),
      policy: (board) => (opened.push(board), live.policy(board)),
      // None fires: what a board does, it does at a call.
      timers: { set: () => undefined, clear: () => {} },
      onError: (e) => errors.push(e),
      ...more,
    });
    cleanup.push(() => host.close());
    let n = 0;
    return {
      ...live,
      host,
      clock,
      opened,
      errors,
      board: async () => (await host.create()).board,
      /** Send one envelope: "ok", or the code it is refused with. `rest` goes on top of it. */
      async send(board: string, words: string, rest: Json = {}): Promise<unknown> {
        const [agent, kind, recipient] = words.split(" ") as [string, string, string];
        const r = await host.send(agent, { v: 1, board, message_id: `m${++n}`, kind, recipient, payload: {}, ...rest });
        return r.ok ? "ok" : (r.error ?? r);
      },
      async forward(board: string, from: string, agent: string): Promise<unknown> {
        const r = await host.forward(from, agent, JSON.stringify({ v: 1, board, message_id: `m${++n}`, kind: "message", recipient: "bob", payload: {} }));
        return r.ok ? "ok" : r.error;
      },
      inbox: async (board: string, agent: string) => ((await host.inbox(board, agent)) as { ok: { items: unknown[] } }).ok.items.length,
    };
  }

  test("an edge taken out or put in counts from the next call, on the board as it is open", async () => {
    const s = await serve(edges("alice message bob"));
    const board = await s.board();
    expect([await s.send(board, "alice message bob"), await s.send(board, "bob message alice")]).toEqual(["ok", "no_edge"]);
    s.replace(edges("bob message alice"));
    expect([await s.send(board, "alice message bob"), await s.send(board, "bob message alice")]).toEqual(["no_edge", "ok"]);
    s.replace(edges("alice message bob"));
    expect([await s.send(board, "alice message bob"), await s.send(board, "bob message alice")]).toEqual(["ok", "no_edge"]);
    expect(await s.inbox(board, "bob")).toBe(2);
    expect(s.opened).toEqual([board]);
  });

  test("whoami shows the edges of the policy in force, or that it cannot list them", async () => {
    const first = edges("alice message bob", "bob message alice", "* assign carol");
    const s = await serve(first);
    const board = await s.board();
    const whoami = async () => ((await s.host.whoami(board, "alice")) as { ok: Json }).ok;
    const list = (...rows: string[]) => ({ edges: rows.map((r) => (({ subject: _, ...edge }) => edge)(row(`alice ${r}`))), complete: true });
    expect(await whoami()).toEqual({ agent: "alice", board, inbox: { cursor: 0, waiting: 0 }, ...list("assign carol", "message bob") });
    s.replace(edges("alice message carol"));
    expect(await whoami()).toMatchObject(list("message carol"));
    s.replace({ edges: [] });
    expect(await whoami()).toMatchObject(list());

    const none = { edges: [], complete: false };
    const evaluator = edgePolicy(() => ({ decision: true }));
    for (const edge of [() => true, evaluator]) {
      const other = await serve(first, { policy: () => ({ ...standalonePolicy(first), edge }) });
      const id = await other.board();
      expect(await other.host.whoami(id, "alice")).toMatchObject({ ok: none });
    }
  });

  test("a call still waiting for its turn is judged by the new policy", async () => {
    const s = await serve(edges("alice message bob"));
    const board = await s.board();
    const waiting = s.send(board, "alice message bob");
    s.replace({ edges: [] });
    expect(await waiting).toBe("no_edge");
  });

  test("what the board has taken stays: a delivered assign and a held claim outlive their edges", async () => {
    const cards = ["bob card.claim @board", "bob card.heartbeat @board"];
    const s = await serve(edges("alice assign bob", "alice card.create @board", ...cards));
    const board = await s.board();
    expect(await s.send(board, "alice assign bob", { message_id: "a1" })).toBe("ok");
    expect(await s.send(board, "alice card.create @board", { card: { id: "T1" }, payload: { title: "t" } })).toBe("ok");
    expect(await s.send(board, "bob card.claim @board", { card: { id: "T1", generation: 1 }, payload: { lease_ms: 60_000 } })).toBe("ok");
    s.replace(edges("carol card.claim @board"));
    // Still there, but bob may neither answer nor renew: those are new writes.
    expect(await s.inbox(board, "bob")).toBe(1);
    expect(await s.host.getCard(board, "alice", "T1")).toMatchObject({ ok: { holder: "bob", state: "working" } });
    const answer = () => s.send(board, "bob result alice", { reply_to: "a1", payload: { status: "completed" } });
    const beat = () => s.send(board, "bob card.heartbeat @board", { card: { id: "T1", lease_epoch: 1 }, payload: { lease_ms: 60_000 } });
    s.clock.t += 30_000;
    expect([await answer(), await beat()]).toEqual(["no_edge", "no_edge"]);
    s.replace(edges("alice assign bob", ...cards));
    expect([await answer(), await beat()]).toEqual(["ok", "ok"]);
  });

  test("a bad config throws and changes nothing", async () => {
    const good = {
      ...edges("alice message bob", "alice assign bob"),
      approval: { deny: ["assign"] },
      limits: { wakeConnections: 1 },
      peers: [{ machine: LAPTOP, agents: ["alice"] }],
    };
    const s = await serve(good);
    const board = await s.board();
    const socket: WakeSocket = { send: () => undefined, close: () => undefined };
    await s.host.openWake(board, "bob", socket, undefined);
    /** One answer from each part of the policy. */
    const parts = async () => [
      await s.send(board, "alice message bob"),
      await s.send(board, "carol message bob"),
      await s.send(board, "alice assign bob"),
      await s.forward(board, LAPTOP, "alice"),
      await s.forward(board, CAVE, "alice"),
      ((await s.host.openWake(board, "bob", socket, undefined)) as Json | undefined)?.error,
    ];
    const before = ["ok", "no_edge", "approval_denied", "ok", "unauthenticated", "rate_limited"];
    expect(await parts()).toEqual(before);

    // Each has one mistake, and differs from the one in force in every other part.
    const other = { ...edges("carol message bob"), approval: {}, limits: { wakeConnections: 9 }, peers: [{ machine: CAVE, agents: ["alice"] }] };
    const bad: [unknown, string][] = [
      [undefined, "config: must be an object"],
      [Promise.resolve(other), "config.edges: missing"],
      [{ ...other, edges: [...other.edges, row("alice nope bob")] }, "edges[1].action"],
      [{ ...other, approval: { deny: ["nope"] } }, "approval.deny[0]"],
      [{ ...other, limits: { wakeConnections: 9, cascadeBatch: 0 } }, "limits.cascadeBatch"],
      [{ ...other, limits: { wakeConnections: 9, readsPerAgent: { perSecond: 1, burst: 0.5 } } }, "limits.readsPerAgent.burst"],
      [{ ...other, peers: [...other.peers, { machine: CAVE, agents: ["*"] }] }, "peers[1].agents[0]"],
      [{ ...other, limit: {} }, "config.limit: unknown member"],
    ];
    for (const [config, message] of bad) {
      expect(() => s.replace(config as StandaloneConfig)).toThrow(ConfigError);
      expect(() => s.replace(config as StandaloneConfig)).toThrow(message);
    }
    expect(() => s.replace(loadConfig('{ "edges": ['))).toThrow(ConfigError);
    expect(await parts()).toEqual(before);

    s.replace(other);
    expect(await parts()).toEqual(["no_edge", "ok", "no_edge", "unauthenticated", "no_edge", undefined]);
  });

  test("a machine taken out of peers is refused from its next call on, and one put in is served", async () => {
    const peers = (...rows: [string, string][]) => ({ ...edges("alice message bob", "a@laptop message bob"), peers: rows.map(([m, a]) => ({ machine: m, agents: [a] })) });
    const s = await serve(peers([LAPTOP, "alice"], [LAPTOP, "bob"]));
    const board = await s.board();
    const query = async (from: string) => {
      const r = await s.host.query(board, from, "bob", "inbox");
      return r.ok ? "ok" : r.error;
    };
    expect([await s.forward(board, LAPTOP, "alice"), await query(LAPTOP), await s.forward(board, CAVE, "alice"), await query(CAVE)]).toEqual(["ok", "ok", "unauthenticated", "unauthenticated"]);
    s.replace(peers([CAVE, "alice"], [CAVE, "bob"], [LAPTOP, "*@laptop"]));
    expect([await s.forward(board, LAPTOP, "alice"), await query(LAPTOP), await s.forward(board, CAVE, "alice"), await query(CAVE)]).toEqual(["unauthenticated", "unauthenticated", "ok", "ok"]);
    expect(await s.forward(board, LAPTOP, "a@laptop")).toBe("ok");
    s.replace(peers());
    expect([await s.forward(board, LAPTOP, "a@laptop"), await query(CAVE)]).toEqual(["unauthenticated", "unauthenticated"]);
    // What was forwarded before stays.
    expect(await s.inbox(board, "bob")).toBe(3);
  });

  test("the approval gate follows", async () => {
    const config = edges("alice message bob", "alice assign bob");
    const s = await serve({ ...config, approval: { deny: ["message"] } });
    const board = await s.board();
    const both = async () => [await s.send(board, "alice message bob"), await s.send(board, "alice assign bob")];
    expect(await both()).toEqual(["approval_denied", "ok"]);
    s.replace({ ...config, approval: { deny: ["assign"] } });
    expect(await both()).toEqual(["ok", "approval_denied"]);
    s.replace(config);
    expect(await both()).toEqual(["ok", "ok"]);
  });

  test("a new limit refills nobody: writes, creates and reads go on from what was left", async () => {
    const slow = (burst: number) => ({ perSecond: 0.001, burst });
    const config = (limits: StandaloneConfig["limits"]) => ({ ...edges("* message bob", "* card.create @board"), limits });
    const first = { writesPerSender: slow(3), readsPerAgent: slow(2), createsPerHour: 1 };
    const s = await serve(config(first));
    const board = await s.board();
    const write = (agent: string) => s.send(board, `${agent} message bob`);
    let card = 0;
    const create = (agent: string) => s.send(board, `${agent} card.create @board`, { card: { id: `T${++card}` }, payload: { title: "t" } });
    const read = async (agent: string) => ((await s.host.ready(board, agent)).ok ? "ok" : "rate_limited");
    expect([await create("alice"), await create("alice"), await write("alice"), await write("alice"), await write("alice")]).toEqual(["ok", "rate_limited", "ok", "ok", "rate_limited"]);
    expect([await read("alice"), await read("alice"), await read("alice")]).toEqual(["ok", "ok", "rate_limited"]);

    const empty = async () => expect([await create("alice"), await write("alice"), await read("alice")]).toEqual(["rate_limited", "rate_limited", "rate_limited"]);
    s.replace(config(first));
    await empty();
    s.replace(config({ writesPerSender: slow(100), readsPerAgent: slow(100), createsPerHour: 100 }));
    await empty();
    s.replace(config({ writesPerSender: null, readsPerAgent: null, createsPerHour: null }));
    expect([await create("alice"), await write("alice"), await read("alice")]).toEqual(["ok", "ok", "ok"]);
    s.clock.t += 60_000;
    s.replace(config(first));
    await empty();
    // Another agent has all of its own.
    expect([await create("carol"), await write("carol"), await read("carol")]).toEqual(["ok", "ok", "ok"]);
  });

  test("the limits the board's own facts are held to follow", async () => {
    const config = (limits: StandaloneConfig["limits"]) => ({ ...edges("alice message bob", "alice card.create @board", "bob card.claim @board"), limits });
    const s = await serve(config({}));
    const board = await s.board();
    for (const id of ["T1", "T2"]) expect(await s.send(board, "alice card.create @board", { card: { id }, payload: { title: id } })).toBe("ok");
    const claim = (id: string) => s.send(board, "bob card.claim @board", { card: { id, generation: 1 }, payload: { lease_ms: 60_000 } });
    expect([await claim("T1"), await s.send(board, "alice message bob")]).toEqual(["ok", "ok"]);
    s.replace(config({ leaseMsMax: 30_000, waitingDeliveries: 1 }));
    expect([await claim("T2"), await s.send(board, "alice message bob")]).toEqual(["rate_limited", "rate_limited"]);
    // The lease that is held keeps its length.
    expect(await s.host.getCard(board, "bob", "T1")).toMatchObject({ ok: { holder: "bob", lease_expires_at: T0 + 60_000 } });
    s.replace(config({ storedBytes: 1 }));
    expect([await claim("T2"), await s.send(board, "alice message bob")]).toEqual(["rate_limited", "rate_limited"]);
    s.replace(config({}));
    expect([await claim("T2"), await s.send(board, "alice message bob")]).toEqual(["ok", "ok"]);
  });

  test("fewer wake streams allowed: the open ones stay, a new one waits for its place", async () => {
    const s = await serve({ edges: [], limits: { wakeConnections: 3 } });
    const board = await s.board();
    const closed: number[] = [];
    const sockets = [1, 2, 3].map((i): WakeSocket => ({ send: () => undefined, close: () => void closed.push(i) }));
    const open = async (socket: WakeSocket) => (await s.host.openWake(board, "bob", socket, undefined))?.error;
    expect([await open(sockets[0]!), await open(sockets[1]!)]).toEqual([undefined, undefined]);
    s.replace({ edges: [], limits: { wakeConnections: 1 } });
    expect([closed, await open(sockets[2]!)]).toEqual([[], "rate_limited"]);
    s.host.closeWake(board, "bob", sockets[0]!);
    expect(await open(sockets[2]!)).toBe("rate_limited");
    s.host.closeWake(board, "bob", sockets[1]!);
    expect(await open(sockets[2]!)).toBeUndefined();
  });

  test("cascades that wait follow the new pace and batch from the next call on", async () => {
    const config = (limits: StandaloneConfig["limits"]) => ({ ...edges("alice card.create @board", "bob card.claim @board", "bob card.transition @board"), limits });
    const s = await serve(config({ cascades: { perSecond: 0.001, burst: 1 }, cascadeBatch: 1 }));
    const board = await s.board();
    const create = (id: string, prerequisites: Json[] = []) => s.send(board, "alice card.create @board", { card: { id }, payload: { title: id, prerequisites } });
    expect(await create("root")).toBe("ok");
    for (const id of ["d1", "d2", "d3", "d4", "d5"]) expect(await create(id, [{ card: "root", on_failure: "cancel" }])).toBe("ok");
    /** In one call. A batch it sets off runs after its answer. */
    const canceled = async () => ((await s.host.cards(board, "alice")) as { ok: { cards: { state: string }[] } }).ok.cards.filter((c) => c.state === "canceled").length;
    expect(await s.send(board, "bob card.claim @board", { card: { id: "root", generation: 1 } })).toBe("ok");
    expect(await s.send(board, "bob card.transition @board", { card: { id: "root", generation: 2, lease_epoch: 1 }, payload: { to: "failed" } })).toBe("ok");
    // One was written, and the others wait 1,000 seconds each.
    expect([await canceled(), await canceled()]).toEqual([1, 1]);
    s.replace(config({ cascades: null, cascadeBatch: 3 }));
    expect([await canceled(), await canceled(), await canceled()]).toEqual([1, 4, 5]);
    expect(s.errors).toEqual([]);
  });

  test("every board follows, one opened later too, and each keeps counts of its own", async () => {
    const config = (words: string) => ({ ...edges(words), limits: { writesPerSender: { perSecond: 0.001, burst: 2 } } });
    const s = await serve(config("alice message bob"));
    const [one, two] = [await s.board(), await s.board()];
    expect([await s.send(one, "alice message bob"), await s.send(one, "alice message bob"), await s.send(two, "alice message bob")]).toEqual(["ok", "ok", "ok"]);
    s.replace(config("alice message carol"));
    const three = await s.board();
    const sent = await Promise.all([one, two, three].map((b) => s.send(b, "alice message carol")));
    expect(sent).toEqual(["rate_limited", "ok", "ok"]);
    expect([await s.send(three, "alice message bob"), await s.send(two, "alice message carol")]).toEqual(["no_edge", "rate_limited"]);
    expect(s.opened).toEqual([one, two, three]);
  });

  describe("replace from inside a write (section 12.5)", () => {
    const first = edges("alice message bob");
    const next = edges("carol message bob");

    test("a policy callback of the deployment's own is refused, and the write goes on under the old policy", async () => {
      const refused: unknown[] = [];
      const live = livePolicy(first);
      const s = await serve(first, {
        policy: (board) => {
          const p = live.policy(board);
          const approve: typeof p.approve = (stored) => {
            try {
              live.replace(next);
            } catch (e) {
              refused.push(e);
            }
            return p.approve(stored);
          };
          return { ...p, approve };
        },
      });
      const board = await s.board();
      expect(await s.send(board, "alice message bob")).toBe("ok");
      expect(refused).toEqual([expect.objectContaining({ message: expect.stringContaining("in the middle of a write") })]);
      expect(refused[0]).not.toBeInstanceOf(ConfigError);
      expect([await s.send(board, "carol message bob"), await s.send(board, "alice message bob")]).toEqual(["no_edge", "ok"]);
      live.replace(next);
      expect([await s.send(board, "carol message bob"), await s.send(board, "alice message bob")]).toEqual(["ok", "no_edge"]);
    });

    test("a signer that lets the error out fails its write, and nothing has changed", async () => {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      let swap: (() => void) | undefined;
      const s = await serve(first, {
        signer: () => ({
          keyId: `ed25519:${publicKey.export({ format: "jwk" }).x}`,
          sign: (message) => {
            swap?.();
            return new Uint8Array(sign(null, message, privateKey));
          },
        }),
      });
      const board = await s.board();
      swap = () => s.replace(next);
      expect(await s.send(board, "alice message bob")).toMatchObject({ host_error: expect.any(String) });
      swap = undefined;
      expect(await s.inbox(board, "bob")).toBe(0);
      expect([await s.send(board, "alice message bob"), await s.send(board, "carol message bob")]).toEqual(["ok", "no_edge"]);
    });

    test("a listener hears of a write that is over, so it may replace", async () => {
      const s = await serve(first);
      const board = await s.board();
      const stop = s.host.subscribe(() => s.replace(next));
      expect(await s.send(board, "alice message bob")).toBe("ok");
      stop();
      expect([await s.send(board, "alice message bob"), await s.send(board, "carol message bob")]).toEqual(["no_edge", "ok"]);
      expect(s.errors).toEqual([]);
    });
  });
});
