// The standalone edge-kind policy, approval gate and admission default, unit
// by unit and then driving a real board. The end-to-end test needs the wasm:
//   cargo build -p caravanserai-core-wasm --target wasm32-unknown-unknown --release

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { BunBoard } from "@caravanserai/core/bun";
import { Core } from "@caravanserai/core";
import { Admission, type AdmitRequest, DEFAULT_LIMITS } from "@caravanserai/core/admission";
import {
  type AccessRequest,
  admitAll,
  approvalGate,
  ConfigError,
  configEvaluator,
  edgePolicy,
  loadConfig,
  parseConfig,
  peerPolicy,
  type StandaloneConfig,
  standalonePolicy,
} from "../src/policy";
import { hashToken, staticTokens, type TokenCheck } from "../src/tokens";

/** An admission request for a plain message, with `over` on top. */
function request(over: Partial<AdmitRequest> = {}): AdmitRequest {
  return {
    board: "01JF3Q2Z8X5V7W9Y0A1B2C3D4E",
    sender: "alice",
    kind: "message",
    recipient: "bob",
    card: null,
    bytes: 200,
    lease_ms: null,
    waiting: 0,
    stored_bytes: 0,
    sender_stored_bytes: 0,
    renewed_at: null,
    held_lease_ms: null,
    finishing: false,
    ...over,
  };
}

const FULL: StandaloneConfig = {
  edges: [
    { subject: "alice", action: "send:message", resource: "bob" },
    { subject: "alice", action: "send:assign", resource: "bob" },
    { subject: "*", action: "send:card.create", resource: "@board" },
    { subject: "ops/bot", action: "send:*", resource: "*" },
    { subject: "ops/bot", action: "send:*", resource: "@board" },
    { subject: "carol", action: "send:card.notify", resource: "*" },
  ],
  approval: { deny: ["cancel", "card.handoff"] },
};

function rejects(value: unknown, message: string) {
  expect(() => parseConfig(value)).toThrow(ConfigError);
  expect(() => parseConfig(value)).toThrow(message);
}

const edge = (rule: StandaloneConfig["edges"]) => edgePolicy(configEvaluator(rule));

describe("parseConfig", () => {
  test("accepts a full config and copies it", () => {
    const parsed = parseConfig(FULL);
    expect(parsed).toEqual(FULL);
    expect(parsed.edges).not.toBe(FULL.edges);
    expect(parseConfig({ edges: [] })).toEqual({ edges: [] });
    expect(parseConfig({ edges: [], approval: {} })).toEqual({ edges: [], approval: {} });
  });

  test("loadConfig parses text and refuses bad JSON", () => {
    expect(loadConfig(JSON.stringify(FULL))).toEqual(FULL);
    expect(() => loadConfig("{edges: []")).toThrow(ConfigError);
    expect(() => loadConfig("{edges: []")).toThrow(/^config: not JSON/);
  });

  test("refuses wrong types, with the path", () => {
    rejects(null, "config: must be an object");
    rejects([], "config: must be an object");
    rejects({ edges: {} }, "edges: must be an array");
    rejects({ edges: ["x"] }, "edges[0]: must be an object");
    rejects({ edges: [{ subject: 1, action: "send:message", resource: "bob" }] }, "edges[0].subject: must be a string");
    rejects({ edges: [], approval: [] }, "approval: must be an object");
    rejects({ edges: [], approval: { deny: "message" } }, "approval.deny: must be an array");
    rejects({ edges: [], approval: { deny: [3] } }, "approval.deny[0]: must be a string");
  });

  test("refuses unknown and missing members anywhere", () => {
    rejects({}, "config.edges: missing");
    rejects({ edges: [], aproval: {} }, "config.aproval: unknown member");
    rejects({ edges: [], approval: { allow: [] } }, "approval.allow: unknown member");
    rejects({ edges: [{ subject: "a", action: "send:message", resource: "b", note: "x" }] }, "edges[0].note: unknown member");
    rejects({ edges: [{ subject: "a", action: "send:message" }] }, "edges[0].resource: missing");
  });

  test("refuses bad agent ids", () => {
    const at = (subject: string, resource = "bob") => ({ edges: [FULL.edges[0], { subject, action: "send:message", resource }] });
    rejects(at("@board"), "edges[1].subject: not an agent_id");
    rejects(at("has space"), "edges[1].subject: not an agent_id");
    rejects(at(""), "edges[1].subject: not an agent_id");
    rejects(at("x".repeat(257)), "edges[1].subject: not an agent_id");
    rejects(at("alice", "@bob"), "edges[1].resource: not an agent_id");
    expect(() => parseConfig(at("x".repeat(256), "a.b:c@d/e+f-g~"))).toThrow(/resource/);
    expect(parseConfig(at("x".repeat(256), "a.b:c@d/e+f-9_")).edges).toHaveLength(2);
  });

  test("refuses unknown kinds and bad action forms", () => {
    const act = (action: string) => ({ edges: [{ subject: "a", action, resource: "b" }, { subject: "a", action: "send:message", resource: "b" }].reverse() });
    rejects(act("send:mesage"), 'edges[1].action: unknown kind "mesage"');
    rejects(act("send:card.expire"), 'edges[1].action: unknown kind "card.expire"');
    rejects(act("message"), "edges[1].action: must be");
    rejects(act("send:"), 'edges[1].action: unknown kind ""');
    rejects({ edges: [], approval: { deny: ["message", "card.notify"] } }, 'approval.deny[1]: unknown kind "card.notify"');
  });

  test("refuses rows that could never match", () => {
    rejects({ edges: [{ subject: "a", action: "send:card.claim", resource: "*" }] }, 'edges[0].resource: "card.claim" is sent only to "@board"');
    rejects({ edges: [{ subject: "a", action: "send:message", resource: "@board" }] }, 'edges[0].resource: "message" is never sent to "@board"');
    rejects({ edges: [{ subject: "a", action: "send:card.notify", resource: "@board" }] }, "edges[0].resource");
  });
});

describe("edge evaluation", () => {
  test("exact rows allow only themselves; everything else is denied", () => {
    const e = edge([{ subject: "alice", action: "send:message", resource: "bob" }]);
    expect(e("alice", "bob", "message")).toBe(true);
    expect(e("bob", "alice", "message")).toBe(false);
    expect(e("alice", "bob", "assign")).toBe(false);
    expect(e("alice", "carol", "message")).toBe(false);
    expect(edge([])("alice", "bob", "message")).toBe(false);
  });

  test("no implied edges are added here", () => {
    const e = edge([{ subject: "alice", action: "send:assign", resource: "bob" }]);
    expect(e("alice", "bob", "assign")).toBe(true);
    expect(e("bob", "alice", "result")).toBe(false);
    expect(e("bob", "alice", "progress")).toBe(false);
    expect(e("alice", "bob", "cancel")).toBe(false);
  });

  test("* subject matches any agent", () => {
    const e = edge([{ subject: "*", action: "send:message", resource: "bob" }]);
    expect(e("alice", "bob", "message")).toBe(true);
    expect(e("x/y", "bob", "message")).toBe(true);
    expect(e("alice", "carol", "message")).toBe(false);
  });

  test("* resource matches any agent but never @board", () => {
    const e = edge([
      { subject: "alice", action: "send:message", resource: "*" },
      { subject: "alice", action: "send:card.notify", resource: "*" },
    ]);
    expect(e("alice", "bob", "message")).toBe(true);
    expect(e("alice", "carol", "card.notify")).toBe(true);
    expect(e("alice", "@board", "message")).toBe(false);
    expect(e("alice", "@board", "card.notify")).toBe(false);
    const all = edge([{ subject: "*", action: "send:*", resource: "*" }]);
    expect(all("alice", "bob", "assign")).toBe(true);
    expect(all("alice", "@board", "card.create")).toBe(false);
  });

  test("send:* covers card kinds to @board and the rest to agents", () => {
    const e = edge([
      { subject: "alice", action: "send:*", resource: "@board" },
      { subject: "alice", action: "send:*", resource: "bob" },
    ]);
    for (const k of ["card.create", "card.claim", "card.heartbeat", "card.transition", "card.link", "card.handoff"]) {
      expect(e("alice", "@board", k)).toBe(true);
      expect(e("alice", "bob", k)).toBe(false);
    }
    for (const k of ["message", "assign", "progress", "result", "cancel", "card.notify"]) {
      expect(e("alice", "bob", k)).toBe(true);
      expect(e("alice", "@board", k)).toBe(false);
    }
    expect(e("alice", "@board", "card.expire")).toBe(false);
    expect(e("alice", "bob", "*")).toBe(false);
    expect(e("bob", "@board", "card.create")).toBe(false);
  });

  test("card rows to @board must be named", () => {
    const e = edge([{ subject: "alice", action: "send:card.claim", resource: "@board" }]);
    expect(e("alice", "@board", "card.claim")).toBe(true);
    expect(e("alice", "@board", "card.create")).toBe(false);
  });

  test("a request of unexpected shape denies", () => {
    const ev = configEvaluator([{ subject: "*", action: "send:*", resource: "*" }]);
    const good: AccessRequest = { subject: { type: "agent", id: "alice" }, action: { name: "send:message" }, resource: { type: "agent", id: "bob" } };
    expect(ev(good)).toEqual({ decision: true });
    const bad: unknown[] = [
      undefined,
      null,
      "alice",
      {},
      { ...good, subject: { type: "user", id: "alice" } },
      { ...good, subject: { type: "agent", id: "@board" } },
      { ...good, subject: { type: "agent" } },
      { ...good, action: { name: "message" } },
      { ...good, action: { name: "send:*" } },
      { ...good, action: { name: "send:card.expire" } },
      { ...good, action: "send:message" },
      { ...good, resource: { type: "board", id: "bob" } },
      { ...good, resource: { type: "agent", id: "@board" } },
      { ...good, resource: { type: "agent", id: 7 } },
      { ...good, resource: [] },
    ];
    for (const r of bad) expect(ev(r as AccessRequest)).toEqual({ decision: false });
    // The board's own sender never matches a wildcard subject.
    expect(edge([{ subject: "*", action: "send:*", resource: "*" }])("@board", "bob", "message")).toBe(false);
  });

  test("edgePolicy builds the AuthZEN request and fails closed", () => {
    const seen: AccessRequest[] = [];
    const e = edgePolicy((r) => (seen.push(r), { decision: true }));
    e("alice", "bob", "message");
    e("alice", "@board", "card.claim");
    expect(seen).toEqual([
      { subject: { type: "agent", id: "alice" }, action: { name: "send:message" }, resource: { type: "agent", id: "bob" } },
      { subject: { type: "agent", id: "alice" }, action: { name: "send:card.claim" }, resource: { type: "board", id: "@board" } },
    ]);
    expect(edgePolicy(() => { throw new Error("boom"); })("alice", "bob", "message")).toBe(false);
    expect(edgePolicy(() => ({ decision: "yes" }) as unknown as { decision: boolean })("alice", "bob", "message")).toBe(false);
  });

  test("the evaluator is unaffected by later changes to its rules", () => {
    const rules = [{ subject: "alice", action: "send:message", resource: "bob" }];
    const e = edge(rules);
    rules[0]!.resource = "carol";
    expect(e("alice", "bob", "message")).toBe(true);
    expect(e("alice", "carol", "message")).toBe(false);
  });
});

describe("the list of an agent's edges", () => {
  const RULES: StandaloneConfig["edges"] = [
    { subject: "alice", action: "send:message", resource: "bob" },
    { subject: "bob", action: "send:message", resource: "alice" },
    { subject: "*", action: "send:card.create", resource: "@board" },
    { subject: "alice", action: "send:*", resource: "*" },
    { subject: "bob", action: "send:assign", resource: "carol" },
  ];

  test("has the agent's rows and those of *, as they are written, and agrees with the check", () => {
    const e = edge(RULES);
    const create = { action: "send:card.create", resource: "@board" };
    expect(e.list?.("alice")).toEqual({
      edges: [{ action: "send:message", resource: "bob" }, { action: "send:*", resource: "*" }, create],
      complete: true,
    });
    expect(e.list?.("dave")).toEqual({ edges: [create], complete: true });
    // A subject row of `*` is not an agent of that name.
    expect(edge([RULES[0]!]).list?.("constructor")).toEqual({ edges: [], complete: true });
    let checked = 0;
    for (const agent of ["alice", "bob", "dave"]) {
      for (const { action, resource } of e.list!(agent)!.edges.filter((r) => !`${r.action}${r.resource}`.includes("*"))) {
        expect([agent, action, resource, e(agent, resource, action.slice(5))]).toEqual([agent, action, resource, true]);
        checked++;
      }
    }
    expect(checked).toBe(6);
  });

  test("is the caller's own: a change to it shows in no later list, of that agent or another", () => {
    const e = edge(RULES);
    const [alice, dave] = [structuredClone(e.list!("alice")), structuredClone(e.list!("dave"))];
    const given = e.list!("alice")!.edges as { action: string; resource: string }[];
    for (const row of given) row.resource = "mallory";
    given.length = 1;
    expect(e.list!("alice")).toEqual(alice);
    expect(e.list!("dave")).toEqual(dave);
  });

  test("goes with the edge function it describes", () => {
    const policy = standalonePolicy({ edges: RULES });
    expect(policy.edge.list?.("bob")?.edges).toHaveLength(3);
    expect({ ...policy, edge: () => true }.edge).not.toHaveProperty("list");
    // An evaluator that cannot list makes a policy that cannot.
    expect(edgePolicy(() => ({ decision: true })).list).toBeUndefined();
    const evaluate = Object.assign(() => ({ decision: true }), { list: () => undefined });
    expect(edgePolicy(evaluate).list?.("bob")).toBeUndefined();
  });
});

describe("peer policy", () => {
  const key = (fill: number) => `ed25519:${Buffer.alloc(32, fill).toString("base64url")}`;
  const laptop = key(1);
  const desk = key(2);

  test("allows exact agents and *@suffix patterns for the named machine only", () => {
    const peer = peerPolicy([
      { machine: laptop, agents: ["alice", "*@laptop"] },
      { machine: desk, agents: ["bob"] },
    ]);
    expect(peer(laptop, "alice")).toBe(true);
    expect(peer(laptop, "coder@laptop")).toBe(true);
    // Exactly one `@` (F-06): `x@cave@laptop` reads as a `cave` agent.
    expect(peer(laptop, "x@cave@laptop")).toBe(false);
    expect(peer(laptop, "coder@laptop@laptop")).toBe(false);
    expect(peer(laptop, "@laptop")).toBe(false);
    expect(peer(laptop, "coder@laptop2")).toBe(false);
    expect(peer(laptop, "bob")).toBe(false);
    expect(peer(desk, "bob")).toBe(true);
    expect(peer(desk, "coder@laptop")).toBe(false);
    expect(peer(key(3), "alice")).toBe(false);
    // Outside the grammars: denied without a lookup.
    expect(peer("laptop", "alice")).toBe(false);
    expect(peer(laptop, "@board")).toBe(false);
  });

  test("no peers config allows nothing", () => {
    expect(peerPolicy([])(laptop, "alice")).toBe(false);
    expect(standalonePolicy({ edges: [] }, { admission: false }).peer!(laptop, "alice")).toBe(false);
    const p = standalonePolicy({ edges: [], peers: [{ machine: laptop, agents: ["alice"] }] }, { admission: false });
    expect(p.peer!(laptop, "alice")).toBe(true);
  });

  test("a bad row is a ConfigError naming its path", () => {
    const bad = (peers: unknown) => () => parseConfig({ edges: [], peers });
    expect(bad({})).toThrow("peers: must be an array");
    expect(bad([{ machine: "laptop", agents: ["alice"] }])).toThrow("peers[0].machine: not a machine key_id");
    // 32 bytes end in a base64url character whose low bits are zero.
    expect(bad([{ machine: `${laptop.slice(0, -1)}B`, agents: ["alice"] }])).toThrow("peers[0].machine");
    expect(bad([{ machine: laptop, agents: [] }])).toThrow("peers[0].agents: must name at least one agent");
    expect(bad([{ machine: laptop, agents: ["*"] }])).toThrow('peers[0].agents[0]: not an agent_id or "*@<suffix>"');
    expect(bad([{ machine: laptop, agents: ["*@"] }])).toThrow("peers[0].agents[0]");
    // A suffix with an `@` could only match agent_ids with two (F-06).
    expect(bad([{ machine: laptop, agents: ["*@cave@laptop"] }])).toThrow('peers[0].agents[0]: not an agent_id or "*@<suffix>" (a suffix has no "@")');
    expect(bad([{ machine: laptop, agents: ["@board"] }])).toThrow("peers[0].agents[0]");
    expect(bad([{ machine: laptop, agents: ["alice"], extra: 1 }])).toThrow("peers[0].extra: unknown member");
    expect(loadConfig(JSON.stringify({ edges: [], peers: [{ machine: laptop, agents: ["*@laptop"] }] })).peers).toEqual([
      { machine: laptop, agents: ["*@laptop"] },
    ]);
  });
});

describe("approvalGate and admitAll", () => {
  test("allows by default and denies listed kinds", () => {
    expect(approvalGate()({ kind: "cancel" })).toEqual({ approval: "allow" });
    const gate = approvalGate({ deny: ["cancel"] });
    expect(gate({ kind: "cancel", sender: "alice" })).toEqual({ approval: "deny" });
    expect(gate({ kind: "message" })).toEqual({ approval: "allow" });
  });

  test("fails closed on a stored value without a string kind", () => {
    const gate = approvalGate();
    for (const s of [undefined, null, "message", 1, [], {}, { kind: 1 }, [{ kind: "message" }]]) {
      expect(gate(s)).toEqual({ approval: "deny" });
    }
  });

  test("validates its deny list", () => {
    expect(() => approvalGate({ deny: ["mesage"] })).toThrow('approval.deny[0]: unknown kind "mesage"');
  });

  test("admitAll admits", () => {
    expect(admitAll(request())).toBeUndefined();
  });
});

describe("standalonePolicy", () => {
  test("loadConfig says where a syntax error is", () => {
    expect(() => loadConfig('{"edges": [,]}')).toThrow(/^config: not JSON: syntax \(.+\)$/);
  });

  test("loadConfig refuses duplicate member names", () => {
    expect(() => loadConfig('{"edges":[],"approval":{"deny":["assign"]},"approval":{}}')).toThrow("not JSON: duplicate_name");
  });

  test("an approval left undefined in code allows every kind", () => {
    const p = standalonePolicy({ edges: [], approval: undefined });
    expect(p.approve({ kind: "assign" })).toEqual({ approval: "allow" });
  });

  test("wires edges, approval, admission and clock", () => {
    // FULL has a subject * row; its warning has its own test.
    const p = standalonePolicy(FULL, { now: () => 42, warn: () => {} });
    expect(p.now()).toBe(42);
    expect(p.edge("alice", "bob", "message")).toBe(true);
    expect(p.edge("dave", "@board", "card.create")).toBe(true);
    expect(p.edge("dave", "bob", "message")).toBe(false);
    expect(p.edge("ops/bot", "@board", "card.claim")).toBe(true);
    expect(p.edge("carol", "anyone", "card.notify")).toBe(true);
    expect(p.approve({ kind: "card.handoff" })).toEqual({ approval: "deny" });
    expect(p.approve({ kind: "assign" })).toEqual({ approval: "allow" });
    expect(p.admit(request())).toBeUndefined();
    expect(p.admission?.limits).toEqual(DEFAULT_LIMITS);
  });

  test("defaults the clock to Date.now and takes an admission override", () => {
    const before = Date.now();
    const p = standalonePolicy({ edges: [] }, { admit: () => 500 });
    const t = p.now();
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(Date.now());
    expect(p.admit(request())).toBe(500);
    // A replaced admit replaces the limits too, unless they are given.
    expect(p.admission).toBeUndefined();
  });

  test("applies the threat model's limits, hosted ones for a hosted board, and the config's on top", () => {
    expect(standalonePolicy({ edges: [] }, { hosted: true }).admission?.limits.leaseMsMax).toBe(1_800_000);
    const p = standalonePolicy({ edges: [], limits: { leaseMsMax: 60_000, wakeConnections: null, heldCalls: 1 } }, { hosted: true, now: () => 0 });
    expect(p.admission?.limits).toEqual({ ...DEFAULT_LIMITS, leaseMsMax: 60_000, wakeConnections: null, heldCalls: 1 });
    expect(p.admit(request({ kind: "card.claim", card: "T1", lease_ms: 60_001 }))).toEqual({ retry_after_ms: 60_000, limit: "lease_ms" });
    expect(p.admit(request({ kind: "card.claim", card: "T1", lease_ms: 60_000 }))).toBeUndefined();
    expect(standalonePolicy({ edges: [] }, { admission: false }).admission).toBeUndefined();
  });

  test("warns once about a subject * row unless the tokens are board-restricted (F-05)", async () => {
    const sha256 = await hashToken("t");
    const board = "01JABCDEFGHJKMNPQRSTVWXYZ0";
    const wildcard = () => ({ edges: [{ subject: "alice", action: "send:message", resource: "bob" }, { subject: "*", action: "send:message", resource: "bob" }] });
    const run = (config: StandaloneConfig, tokens?: TokenCheck) => {
      const warnings: string[] = [];
      standalonePolicy(config, { tokens, warn: (m) => warnings.push(m) });
      return warnings;
    };
    // Board-restricted tokens: no warning.
    expect(run(wildcard(), staticTokens([{ agent: "alice", sha256, boards: [board] }]))).toEqual([]);
    // Tokens valid on any board, an unknown check, or no check: a warning naming the row.
    const open = run(wildcard(), staticTokens([{ agent: "alice", sha256 }]));
    expect(open).toHaveLength(1);
    expect(open[0]).toContain('edges[1] has subject "*"');
    expect(open[0]).toContain("not restricted to one board");
    expect(run(wildcard(), async () => "alice")[0]).toContain("unknown");
    expect(run(wildcard())[0]).toContain("pass `tokens`");
    // No subject * row: nothing to warn about.
    expect(run({ edges: [{ subject: "alice", action: "send:message", resource: "bob" }] })).toEqual([]);
    // A policy built per board from one config warns each sink once.
    const config = wildcard();
    const first: string[] = [];
    const sink = (m: string) => first.push(m);
    standalonePolicy(config, { warn: sink });
    standalonePolicy(config, { warn: sink });
    expect(first).toHaveLength(1);
    // A board with its own sink still hears it.
    expect(run(config)).toHaveLength(1);
    // So does a board whose tokens give another reason, on the same sink.
    standalonePolicy(config, { warn: sink, tokens: staticTokens([{ agent: "alice", sha256 }]) });
    expect(first).toHaveLength(2);
    expect(first[1]).toContain("not restricted to one board");
  });

  test("refuses config limits or a clock that the given admission would ignore", () => {
    const limits = { wakeConnections: 1 };
    expect(() => standalonePolicy({ edges: [], limits }, { admit: () => undefined })).toThrow("limits: not applied");
    expect(() => standalonePolicy({ edges: [], limits }, { admission: false })).toThrow("limits: not applied");
    expect(() => standalonePolicy({ edges: [], limits }, { admission: new Admission() })).toThrow("limits: not applied");
    expect(() => standalonePolicy({ edges: [] }, { admission: new Admission(), now: () => 0 })).toThrow("now: not applied");
    // Each alone is fine.
    expect(standalonePolicy({ edges: [] }, { admission: new Admission({}, () => 0) }).admission).toBeInstanceOf(Admission);
  });

  test("validates its limits", () => {
    const bad: [unknown, string][] = [
      [{ writesPerSender: { perSecond: 0, burst: 1 } }, "limits.writesPerSender.perSecond: must be a positive number"],
      [{ writesPerSender: { perSecond: 1 } }, "limits.writesPerSender.burst: missing"],
      [{ readsPerAgent: { perSecond: 1, burst: 0.5 } }, "limits.readsPerAgent.burst: must be at least 1"],
      [{ storedBytes: 1.5 }, "limits.storedBytes: must be a positive integer"],
      [{ storedBytesPerSender: 0 }, "limits.storedBytesPerSender: must be a positive integer"],
      [{ cascadeBatch: null }, "limits.cascadeBatch: must be a positive integer"],
      [{ leaseMs: 1 }, "limits.leaseMs: unknown member"],
      [[], "limits: must be an object"],
    ];
    for (const [limits, message] of bad) expect(() => parseConfig({ edges: [], limits })).toThrow(message);
    expect(parseConfig({ edges: [], limits: { writesPerBoard: null, createsPerHour: 10 } }).limits).toEqual({ writesPerBoard: null, createsPerHour: 10 });
    expect(parseConfig({ edges: [], limits: { storedBytesPerSender: 5 } }).limits).toEqual({ storedBytesPerSender: 5 });
    expect(parseConfig({ edges: [], limits: { storedBytesPerSender: null } }).limits).toEqual({ storedBytesPerSender: null });
  });

  test("validates a config built in code", () => {
    expect(() => standalonePolicy({ edges: [{ subject: "a", action: "send:nope", resource: "b" }] })).toThrow(ConfigError);
  });
});

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("a real board under standalonePolicy", () => {
  const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";

  test("allowed edge, missing edge, implied edge, denied kind", async () => {
    const core = await Core.load(readFileSync(WASM));
    const policy = standalonePolicy(
      loadConfig(
        JSON.stringify({
          edges: [
            { subject: "alice", action: "send:message", resource: "bob" },
            { subject: "alice", action: "send:assign", resource: "bob" },
          ],
          approval: { deny: ["progress"] },
        }),
      ),
    );
    const b = new BunBoard(core, new Database(":memory:"), policy);
    const seed = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    expect(core.call({ ...policy, sql: () => [] }, { op: "open", board: BOARD, seed })).toHaveProperty("ok.key");
    expect(b.init()).toEqual({ ok: {} });
    const env = (id: string, kind: string, recipient: string, extra: Record<string, unknown> = {}) => ({
      v: 1,
      board: BOARD,
      message_id: id,
      kind,
      recipient,
      ...extra,
    });

    expect(b.send("alice", env("m1", "message", "bob", { payload: { text: "hi" } }))).toHaveProperty("ok.receipt");
    // No row lets bob message alice.
    expect(b.send("bob", env("m2", "message", "alice", { payload: { text: "no" } }))).toMatchObject({ error: "no_edge" });
    expect(b.send("alice", env("task", "assign", "bob", { payload: { do: "x" } }))).toHaveProperty("ok.receipt");
    // progress rides the implied edge, then meets the approval gate.
    expect(b.send("bob", env("p1", "progress", "alice", { reply_to: "task", payload: { pct: 50 } }))).toMatchObject({ error: "approval_denied" });
    // result rides the implied edge back to alice and commits.
    expect(b.send("bob", env("r1", "result", "alice", { reply_to: "task", payload: { status: "completed" } }))).toHaveProperty("ok.receipt");
    // The implied edge runs one way only: alice may not answer her own assign.
    expect(b.send("alice", env("r2", "result", "bob", { reply_to: "task", payload: { status: "completed" } }))).toMatchObject({ error: "no_edge" });
  });
});
