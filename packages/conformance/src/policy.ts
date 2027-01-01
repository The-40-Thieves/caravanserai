// The host policy every conformance run uses, and the knobs a case turns to
// change it per board: the clock, edges granted or revoked, rate limits and
// approval decisions. No Bun or Workers imports: the Durable Object fixture
// bundles this file too.

/** Agents the suite's tokens name. `dave` has no edges at all. */
export const AGENTS = ["alice", "bob", "carol", "dave"] as const;
export type AgentName = (typeof AGENTS)[number];

/** Bearer token for an agent. */
export const token = (agent: AgentName) => `tok-${agent}`;

/**
 * Token table shared by both hosts. `tok-board` names `@board` and
 * `tok-bad` names a subject outside the agent_id grammar: the token check
 * must refuse both (spec section 14).
 */
export const TOKENS: Record<string, string> = {
  ...Object.fromEntries(AGENTS.map((a) => [token(a), a])),
  "tok-board": "@board",
  "tok-bad": "Not An Agent",
};

/**
 * A bearer token for `agent` that is good at one board only. A driver that
 * offers `BoardHandle.boardToken` can return this one, and have its token
 * check read it back with `boardTokenOf`.
 */
export const boardToken = (agent: AgentName, board: string) => `${token(agent)}.${board}`;

/** The agent and board a `boardToken` names; undefined for any other token. */
export function boardTokenOf(t: string): { agent: AgentName; board: string } | undefined {
  const agent = AGENTS.find((a) => t.startsWith(`${token(a)}.`));
  return agent && { agent, board: t.slice(token(agent).length + 1) };
}

/**
 * A token whose check fails without deciding (an issuer's keys out of reach):
 * every driver's token check throws on it, and the host must answer 503.
 */
export const THROWING_TOKEN = "tok-throw";

export const CARD_ACTIONS = ["card.create", "card.claim", "card.heartbeat", "card.transition", "card.link", "card.handoff"];

export type Edge = readonly [sender: string, recipient: string, action: string];

/**
 * The edges every board starts with. alice reaches carol only through bob
 * for `message`, so a case can check that reachability grants nothing.
 */
export const BASE_EDGES: readonly Edge[] = [
  ["alice", "bob", "message"],
  ["bob", "alice", "message"],
  ["bob", "carol", "message"],
  ["alice", "bob", "assign"],
  ["alice", "carol", "assign"],
  ...["alice", "bob", "carol"].flatMap((a) => CARD_ACTIONS.map((k) => [a, "@board", k] as const)),
  ["alice", "bob", "card.notify"],
  ["alice", "carol", "card.notify"],
  ["bob", "alice", "card.notify"],
];

/** `{ deny: name }` denies with that name as the `limit`. */
export type Decision = "allow" | "deny" | "hold" | { deny: string };

/** Per-board policy changes. Each `knobs` call replaces the whole set. */
export interface Knobs {
  /** Added to the real clock, in ms. Moves board time forward for lease tests. */
  offset_ms?: number;
  /** Edges added on top of BASE_EDGES. */
  allow?: Edge[];
  /** Edges removed; wins over BASE_EDGES and `allow`. */
  deny?: Edge[];
  /** sender -> retry_after_ms: every write from that sender is rate limited. */
  rate?: Record<string, number>;
  /**
   * `${sender} ${message_id}` -> approval decision. Unlisted envelopes are
   * allowed. A `hold` carries the reference `ref:${message_id}`.
   */
  approvals?: Record<string, Decision>;
  /** Leave queued cascades queued, until the board moves (`BoardHandle.holdCascades`). */
  hold_cascades?: boolean;
}

const key = (e: Edge) => e.join("\u0000");
const BASE = new Set(BASE_EDGES.map(key));

/** How long a held cascade queue asks its host to wait before looking again. */
const HOLD_MS = 100;

/** The policy shape both hosts take (core `Policy`). */
export interface TestPolicy {
  now(): number;
  edge: {
    (sender: string, recipient: string, action: string): boolean;
    /** The agent's edges, for `whoami`: BASE_EDGES with the knobs applied. */
    list(agent: string): { edges: { action: string; resource: string }[]; complete: boolean };
  };
  admit(request: { sender: string; kind: string }): number | undefined;
  approve(stored: unknown): { approval: "allow" } | { approval: "deny"; limit?: string } | { approval: "hold"; ref: string };
  /** No limit on reads or wake streams; cascades run unless `hold_cascades` is set. */
  admission: {
    read(board: string, agent: string): undefined;
    wake(open: number): undefined;
    pacer(board: string): { batch: number; wait(): number; took(): void };
    finish(committed: boolean): void;
  };
}

/** A policy that reads the board's current knobs on every call. */
export function testPolicy(knobs: () => Knobs | undefined): TestPolicy {
  const edge = (sender: string, recipient: string, action: string) => {
    const k = knobs();
    const e = key([sender, recipient, action]);
    if (k?.deny?.some((d) => key(d) === e)) return false;
    return BASE.has(e) || (k?.allow?.some((a) => key(a) === e) ?? false);
  };
  const list = (agent: string) => ({
    edges: [...BASE_EDGES, ...(knobs()?.allow ?? [])]
      .filter(([sender, recipient, action]) => sender === agent && edge(sender, recipient, action))
      .map(([, recipient, action]) => ({ action: `send:${action}`, resource: recipient })),
    complete: true,
  });
  return {
    now: () => Date.now() + (knobs()?.offset_ms ?? 0),
    edge: Object.assign(edge, { list }),
    admit({ sender }) {
      return knobs()?.rate?.[sender];
    },
    approve(stored) {
      const s = stored as { sender?: string; message_id?: string };
      const decision = knobs()?.approvals?.[`${s.sender} ${s.message_id}`] ?? "allow";
      if (typeof decision === "object") return { approval: "deny", limit: decision.deny };
      return decision === "hold" ? { approval: "hold", ref: `ref:${s.message_id}` } : { approval: decision };
    },
    admission: {
      read: () => undefined,
      wake: () => undefined,
      pacer: () => ({ batch: 64, wait: () => (knobs()?.hold_cascades ? HOLD_MS : 0), took: () => {} }),
      finish: () => {},
    },
  };
}
