// Edge-kind policy, admission and approval gate defaults (spec/v1.md
// section 14), read from a plain JSON config. Every call is synchronous and
// does no I/O: the core makes them inside the write transaction. No Bun or
// Workers APIs, so both hosts run this file unchanged.

import type { Edge, EdgeCheck, EdgeList } from "@caravanserai/core";
import { Admission, DEFAULT_LIMITS, HOSTED_LIMITS, type Limits, type Rate } from "@caravanserai/core/admission";
import { inWrite, type Policy, type PolicySource } from "@caravanserai/core/board";
import { parse, PlainJsonError } from "@caravanserai/jcs";
import { RESTRICTIONS } from "./restriction";
import { boardRestricted, isAgentId, type TokenCheck, type Warn } from "./tokens";

/** Kinds an agent sends to another agent (section 5.1). */
export const AGENT_KINDS = ["message", "assign", "progress", "result", "cancel"] as const;

/** Kinds an agent sends to `@board` (section 5.2). */
export const CARD_KINDS = ["card.create", "card.claim", "card.heartbeat", "card.transition", "card.link", "card.handoff"] as const;

/**
 * Every action the core checks an edge for (section 7 step 6): the kinds an
 * agent can send, plus `card.notify`. The board-generated `card.expire` and
 * `card.cascade` are never sent by an agent, so no edge names them.
 */
export const EDGE_ACTIONS = [...AGENT_KINDS, ...CARD_KINDS, "card.notify"] as const;

/** Kinds an `approval.deny` list may name: the ones agents send. */
export const SENT_KINDS = [...AGENT_KINDS, ...CARD_KINDS] as const;

const BOARD = "@board";
const EDGE = new Set<string>(EDGE_ACTIONS);
const CARD = new Set<string>(CARD_KINDS);
const SENT = new Set<string>(SENT_KINDS);

/**
 * One AuthZEN-shaped allow row. `subject` is an agent_id or `*`; `action` is
 * `send:<action>` or `send:*`; `resource` is an agent_id, `@board` or `*`,
 * where `*` matches any agent but never `@board`. Card kinds go only to
 * `@board` and nothing else does, so `send:*` towards `@board` covers the
 * card kinds and towards an agent covers the rest.
 */
export interface EdgeRule {
  subject: string;
  action: string;
  resource: string;
}

/** The standalone policy document a host reads from a file. */
export interface StandaloneConfig {
  /** Allow rows. Anything no row allows is denied. */
  edges: EdgeRule[];
  /** Kinds the approval gate denies; absent allows every kind. */
  approval?: { deny?: string[] };
  /**
   * Admission limits that replace the defaults (`DEFAULT_LIMITS`, or
   * `HOSTED_LIMITS` for a hosted board). `null` turns a limit off.
   */
  limits?: Partial<Limits>;
  /**
   * Peer policy (spec/v1.md section 12.5): which machines may speak for
   * which agents in a federated `forward` or `query`. Absent or empty, no
   * machine may.
   */
  peers?: PeerRule[];
}

/**
 * One peer policy row: the machine `machine` (its key_id, `ed25519:` and
 * the base64url of its 32-byte public key) may speak for each agent in
 * `agents`. An entry is an exact agent_id, or `*@<suffix>`, which matches
 * every agent_id `<name>@<suffix>` with exactly one `@`: `<name>` is not
 * empty and has no `@`, and `<suffix>` has none either. So `*@laptop`
 * matches `coder@laptop` but not `x@cave@laptop`, which reads as a `cave`
 * agent (threat model F-06). There is no bare `*`: name the agents a
 * machine runs.
 */
export interface PeerRule {
  machine: string;
  agents: string[];
}

/** A config that failed validation. The message starts with the JSON path. */
export class ConfigError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`${path}: ${reason}`);
    this.name = "ConfigError";
  }
}

type Obj = Record<string, unknown>;

function object(value: unknown, path: string, members: readonly string[], required: readonly string[]): Obj {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ConfigError(path, "must be an object");
  const o = value as Obj;
  for (const k of Object.keys(o)) {
    if (!members.includes(k)) throw new ConfigError(`${path}.${k}`, "unknown member");
  }
  for (const k of required) {
    if (!(k in o)) throw new ConfigError(`${path}.${k}`, "missing");
  }
  return o;
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new ConfigError(path, "must be an array");
  return value;
}

function string(value: unknown, path: string): string {
  if (typeof value !== "string") throw new ConfigError(path, "must be a string");
  return value;
}

function rule(value: unknown, path: string): EdgeRule {
  const o = object(value, path, ["subject", "action", "resource"], ["subject", "action", "resource"]);
  const subject = string(o.subject, `${path}.subject`);
  const action = string(o.action, `${path}.action`);
  const resource = string(o.resource, `${path}.resource`);
  if (subject !== "*" && !isAgentId(subject)) throw new ConfigError(`${path}.subject`, `not an agent_id or "*": ${JSON.stringify(subject)}`);
  if (!action.startsWith("send:")) throw new ConfigError(`${path}.action`, `must be "send:<action>" or "send:*": ${JSON.stringify(action)}`);
  const name = action.slice(5);
  if (name !== "*" && !EDGE.has(name)) throw new ConfigError(`${path}.action`, `unknown kind ${JSON.stringify(name)}`);
  if (resource !== "*" && resource !== BOARD && !isAgentId(resource)) {
    throw new ConfigError(`${path}.resource`, `not an agent_id, "@board" or "*": ${JSON.stringify(resource)}`);
  }
  // A row that can never match is a typo, not a policy: card kinds go only
  // to the board, and nothing else does.
  if (name !== "*" && CARD.has(name) !== (resource === BOARD)) {
    throw new ConfigError(`${path}.resource`, CARD.has(name) ? `"${name}" is sent only to "@board"` : `"${name}" is never sent to "@board"`);
  }
  return { subject, action, resource };
}

/** A machine key_id: `ed25519:` and the unpadded base64url of 32 bytes. */
const MACHINE_KEY = /^ed25519:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/**
 * The part of an agent_id after its only `@`: what a `*@<suffix>` pattern
 * names. It has no `@` of its own, since a suffix pattern matches only
 * agent_ids with exactly one (F-06).
 */
const AGENT_SUFFIX = /^[A-Za-z0-9._:/+-]{1,254}$/;

/** Whether `value` is a machine key_id. */
export function isMachineKey(value: unknown): value is string {
  return typeof value === "string" && MACHINE_KEY.test(value);
}

function peerRule(value: unknown, path: string): PeerRule {
  const o = object(value, path, ["machine", "agents"], ["machine", "agents"]);
  const machine = string(o.machine, `${path}.machine`);
  if (!isMachineKey(machine)) {
    throw new ConfigError(`${path}.machine`, `not a machine key_id ("ed25519:" and base64url of 32 bytes): ${JSON.stringify(machine)}`);
  }
  const agents = array(o.agents, `${path}.agents`).map((a, i) => {
    const agent = string(a, `${path}.agents[${i}]`);
    const ok = agent.startsWith("*@") ? AGENT_SUFFIX.test(agent.slice(2)) : isAgentId(agent);
    if (!ok) {
      throw new ConfigError(
        `${path}.agents[${i}]`,
        `not an agent_id or "*@<suffix>" (a suffix has no "@"): ${JSON.stringify(agent)}`,
      );
    }
    return agent;
  });
  // A row that grants nothing is a mistake, not a policy.
  if (agents.length === 0) throw new ConfigError(`${path}.agents`, "must name at least one agent");
  return { machine, agents };
}

/**
 * Peer policy from config rows (section 12.5). Rows are compiled once into
 * exact pairs and suffixes per machine, so a call does no I/O. Anything no
 * row allows, and any machine or agent outside its grammar, is denied.
 */
export function peerPolicy(rules: PeerRule[]): NonNullable<Policy["peer"]> {
  const exact = new Set<string>();
  const suffixes = new Map<string, string[]>();
  for (const r of parseConfig({ edges: [], peers: rules }).peers ?? []) {
    for (const a of r.agents) {
      if (a.startsWith("*@")) {
        const list = suffixes.get(r.machine) ?? [];
        list.push(a.slice(1));
        suffixes.set(r.machine, list);
      } else {
        exact.add(`${r.machine}\u0000${a}`);
      }
    }
  }
  return (machine, agent) => {
    if (!isMachineKey(machine) || !isAgentId(agent)) return false;
    if (exact.has(`${machine}\u0000${agent}`)) return true;
    // `<name>@suffix` with exactly one `@`: the suffix has none, so the
    // agent's only `@` must be the one the suffix starts with (F-06).
    const at = agent.indexOf("@");
    if (at < 1 || agent.indexOf("@", at + 1) !== -1) return false;
    const suffix = agent.slice(at);
    return (suffixes.get(machine) ?? []).includes(suffix);
  };
}

const RATE_LIMITS = ["writesPerSender", "writesPerBoard", "cascades", "readsPerAgent"] as const;
const COUNT_LIMITS = [
  "heartbeatDivisor",
  "createsPerHour",
  "waitingDeliveries",
  "storedBytes",
  "storedBytesPerSender",
  "leaseMsMax",
  "cascadeBatch",
  "wakeConnections",
  "heldCalls",
] as const;

function positive(value: unknown, path: string, integer: boolean): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || (integer && !Number.isSafeInteger(value))) {
    throw new ConfigError(path, integer ? "must be a positive integer" : "must be a positive number");
  }
  return value;
}

function rate(value: unknown, path: string): Rate {
  const o = object(value, path, ["perSecond", "burst"], ["perSecond", "burst"]);
  const perSecond = positive(o.perSecond, `${path}.perSecond`, false);
  const burst = positive(o.burst, `${path}.burst`, false);
  if (burst < 1) throw new ConfigError(`${path}.burst`, "must be at least 1");
  return { perSecond, burst };
}

function limits(value: unknown, path: string): Partial<Limits> {
  const o = object(value, path, [...RATE_LIMITS, ...COUNT_LIMITS], []);
  const out: Record<string, unknown> = {};
  for (const k of RATE_LIMITS) {
    if (k in o) out[k] = o[k] === null ? null : rate(o[k], `${path}.${k}`);
  }
  for (const k of COUNT_LIMITS) {
    if (!(k in o)) continue;
    // The batch size is not a limit that can be off.
    if (o[k] === null && k !== "cascadeBatch") out[k] = null;
    else out[k] = positive(o[k], `${path}.${k}`, true);
  }
  return out as Partial<Limits>;
}

function denyList(value: unknown, path: string): string[] {
  return array(value, path).map((k, i) => {
    const kind = string(k, `${path}[${i}]`);
    if (!SENT.has(kind)) throw new ConfigError(`${path}[${i}]`, `unknown kind ${JSON.stringify(kind)}`);
    return kind;
  });
}

/**
 * Validate a config strictly and return a fresh copy. Unknown members, wrong
 * types, bad agent ids and unknown kinds throw a ConfigError naming the path,
 * so a typo never silently opens or closes an edge.
 */
export function parseConfig(value: unknown): StandaloneConfig {
  const o = object(value, "config", ["edges", "approval", "limits", "peers"], ["edges"]);
  const edges = array(o.edges, "edges").map((r, i) => rule(r, `edges[${i}]`));
  const out: StandaloneConfig = { edges };
  // An absent approval (or one left undefined in code) allows every kind.
  if (o.approval !== undefined) {
    const a = object(o.approval, "approval", ["deny"], []);
    out.approval = "deny" in a ? { deny: denyList(a.deny, "approval.deny") } : {};
  }
  if (o.limits !== undefined) out.limits = limits(o.limits, "limits");
  if (o.peers !== undefined) out.peers = array(o.peers, "peers").map((r, i) => peerRule(r, `peers[${i}]`));
  return out;
}

/**
 * Parse config file text, then parseConfig. The parser refuses duplicate
 * member names, where JSON.parse would silently keep the last one.
 */
export function loadConfig(text: string): StandaloneConfig {
  let value: unknown;
  try {
    value = parse(text);
  } catch (e) {
    let reason = e instanceof PlainJsonError ? e.reason : e instanceof Error ? e.message : String(e);
    if (reason === "syntax") {
      // JSON.parse's message says more: what it found and, on some runtimes, where.
      try {
        JSON.parse(text);
      } catch (detail) {
        if (detail instanceof Error) reason = `syntax (${detail.message})`;
      }
    }
    throw new ConfigError("config", `not JSON: ${reason}`);
  }
  return parseConfig(value);
}

/** An OpenID AuthZEN Access Evaluation request. */
export interface AccessRequest {
  subject: { type: "agent"; id: string };
  action: { name: string };
  resource: { type: "agent" | "board"; id: string };
}

/** An AuthZEN evaluator: the seam where Cedar or OpenFGA can replace the config. */
export type AccessEvaluator = {
  (request: AccessRequest): { decision: boolean };
  /**
   * The edges of `agent`, for `whoami`. Optional. They must agree with the
   * decisions. Synchronous. undefined when this evaluator cannot list them.
   */
  list?(agent: string): EdgeList | undefined;
};

function member(o: unknown, key: string): unknown {
  return o !== null && typeof o === "object" && !Array.isArray(o) ? (o as Obj)[key] : undefined;
}

/**
 * Read a request into (subject, action, resource), or undefined if its shape
 * is anything but the one edgePolicy builds: a known action, an agent
 * subject, and a resource whose type matches its id.
 */
function readRequest(request: unknown): [string, string, string] | undefined {
  const subject = member(request, "subject");
  const action = member(request, "action");
  const resource = member(request, "resource");
  const sid = member(subject, "id");
  const name = member(action, "name");
  const rid = member(resource, "id");
  const rtype = member(resource, "type");
  if (member(subject, "type") !== "agent" || !isAgentId(sid)) return undefined;
  if (typeof name !== "string" || !name.startsWith("send:") || !EDGE.has(name.slice(5))) return undefined;
  if (rtype === "board" ? rid !== BOARD : rtype !== "agent" || !isAgentId(rid)) return undefined;
  return [sid, name.slice(5), rid as string];
}

const key = (subject: string, action: string, resource: string) => `${subject}\u0000${action}\u0000${resource}`;

/**
 * Evaluate requests against config rows. Rows are compiled into a set once,
 * so a call is at most eight lookups however many rows there are. Anything
 * no row allows, and any request of unexpected shape, is denied. Its `list`
 * has the rows of the agent and of `*`, as they are written, and is complete.
 */
export function configEvaluator(rules: EdgeRule[]): AccessEvaluator {
  const { edges } = parseConfig({ edges: rules });
  const rows = new Set(edges.map((r) => key(r.subject, r.action.slice(5), r.resource)));
  const bySubject = new Map<string, Edge[]>();
  for (const { subject, action, resource } of edges) {
    const own = bySubject.get(subject);
    if (own === undefined) bySubject.set(subject, [{ action, resource }]);
    else own.push({ action, resource });
  }
  const evaluate: AccessEvaluator = (request) => {
    const read = readRequest(request);
    if (!read) return { decision: false };
    const [s, a, r] = read;
    // `*` as a resource stands for any agent, never the board. `send:*`
    // covers card kinds towards the board and the rest towards agents.
    const toBoard = r === BOARD;
    const resources = toBoard ? [r] : [r, "*"];
    const actions = CARD.has(a) === toBoard ? [a, "*"] : [a];
    for (const subject of [s, "*"]) {
      for (const action of actions) {
        for (const resource of resources) {
          if (rows.has(key(subject, action, resource))) return { decision: true };
        }
      }
    }
    return { decision: false };
  };
  evaluate.list = (agent) => ({ edges: [agent, "*"].flatMap((subject) => (bySubject.get(subject) ?? []).map((row) => ({ ...row }))), complete: true });
  return evaluate;
}

/**
 * The core's `edge(sender, recipient, action)` call as an AuthZEN request:
 * subject `sender`, action `send:<action>`, resource `recipient`. Adds no
 * implied edges: the core does that (section 5.4). A throwing evaluator, or
 * a decision that is not `true`, denies. It can list an agent's edges when
 * the evaluator can.
 */
export function edgePolicy(evaluate: AccessEvaluator): Policy["edge"] {
  const edge: EdgeCheck = (sender, recipient, action) => {
    try {
      return (
        evaluate({
          subject: { type: "agent", id: sender },
          action: { name: `send:${action}` },
          resource: recipient === BOARD ? { type: "board", id: BOARD } : { type: "agent", id: recipient },
        }).decision === true
      );
    } catch {
      return false;
    }
  };
  if (evaluate.list !== undefined) edge.list = (agent) => evaluate.list?.(agent);
  return edge;
}

/**
 * The approval gate: deny a stored envelope whose kind is listed, allow the
 * rest. A stored value without a string `kind` is denied (fail closed).
 */
export function approvalGate(config: { deny?: string[] } = {}): Policy["approve"] {
  const deny = new Set(parseConfig({ edges: [], approval: config }).approval?.deny ?? []);
  return (stored) => {
    const kind = member(stored, "kind");
    if (typeof kind !== "string") return { approval: "deny" };
    return { approval: deny.has(kind) ? "deny" : "allow" };
  };
}

/** Admission that admits everything: for tests, or a host that limits writes elsewhere. */
export const admitAll: Policy["admit"] = (_request) => undefined;

/** Options for standalonePolicy. */
export interface PolicyOptions {
  /** The board clock. Default: the wall clock. Refused with an `admission`, which has its own. */
  now?: () => number;
  /**
   * Replaces admission of writes. Reads, wake streams and cascades then go
   * unlimited unless `admission` is also given. Refused with config `limits`.
   */
  admit?: Policy["admit"];
  /** Replaces the admission limits, or `false` for none at all. Refused with config `limits`. */
  admission?: Admission | false;
  /** A hosted board (the Durable Object host): leases of at most 30 minutes by default. */
  hosted?: boolean;
  /**
   * The board's token check, so a subject `*` row can be checked against it
   * (threat model F-05): such a row grants every token the check accepts,
   * which is safe only when tokens are restricted to their board. For
   * liveTokens, its `check`, which also warns when a later list is not.
   */
  tokens?: TokenCheck;
  /**
   * Where load-time warnings go. Default: console.warn. Pass the same
   * function for every board: each distinct warning reaches it once.
   */
  warn?: Warn;
}

/** The default warning sink: one function, so warn-once can key on it. */
const consoleWarn: Warn = (message) => console.warn(message);

/**
 * The warnings each config has already sent to each sink, so a policy built
 * per board sends each sink each distinct warning once: a board with its
 * own `warn`, or whose tokens give another reason, still hears it. Sinks
 * are told apart by identity, so pass one `warn` function for every board.
 */
const WARNED = new WeakMap<object, WeakMap<Warn, Set<string>>>();

const hasWildcard = (c: StandaloneConfig) => c.edges.some((e) => e.subject === "*");

/** What liveTokens asks of a config that is never replaced and has a subject `*` row: one function, so that it is kept once. */
const always = () => true;

/** The F-05 warning of the policy `by` for subject `*` rows, or undefined when the tokens make them safe. */
function wildcardWarning(by: string, c: StandaloneConfig, tokens: TokenCheck | undefined): string | undefined {
  const rows = c.edges.flatMap((e, i) => (e.subject === "*" ? [`edges[${i}]`] : []));
  if (rows.length === 0) return undefined;
  const restricted = tokens === undefined ? undefined : boardRestricted(tokens);
  if (restricted === true) return undefined;
  const why =
    restricted === false
      ? "the token check accepts tokens that are not restricted to one board"
      : tokens === undefined
        ? `no token check was given to ${by} (pass \`tokens\`) to show its tokens are restricted to one board`
        : RESTRICTIONS.has(tokens)
          ? "the token check asks a function for its list, so whether its tokens are restricted to one board is not known here"
          : "the token check was not built by staticTokens, liveTokens or jwtTokens, so whether its tokens are restricted to one board is unknown";
  return (
    `${by}: ${rows.join(", ")} has subject "*", which grants every token the check accepts, and ${why}. ` +
    'Use "*" only with board-restricted tokens: static tokens that all name `boards`, or jwtTokens without a fallback `audience` (threat model F-05).'
  );
}

/** The parts of a policy that a config decides, limits aside. Each works on a copy of its rows. */
const rulesOf = (c: StandaloneConfig) => ({
  edge: edgePolicy(configEvaluator(c.edges)),
  approve: approvalGate(c.approval),
  peer: peerPolicy(c.peers ?? []),
});

/** Every limit of a config: its own over the defaults. */
const limitsOf = (c: StandaloneConfig, hosted: boolean | undefined): Limits => ({ ...(hosted ? HOSTED_LIMITS : DEFAULT_LIMITS), ...c.limits });

const wallClock = () => Date.now();

/**
 * The standalone policy: config edges, the config approval gate, the
 * admission limits of the threat model (`DEFAULT_LIMITS`, or
 * `HOSTED_LIMITS` when `hosted`, with the config's `limits` on top) and
 * the wall clock, each replaceable through `options`. The config is
 * validated again here, so one built in code is held to the same rules as
 * one read from a file. Call it once per board: the limits keep their
 * counts per board either way. For a config that can change while the host
 * runs, see livePolicy.
 */
export function standalonePolicy(config: StandaloneConfig, options: PolicyOptions = {}): Policy & { admission?: Admission } {
  const c = parseConfig(config);
  // Refuse options that would silently drop part of the config or the clock.
  if (c.limits !== undefined && (options.admit !== undefined || options.admission !== undefined)) {
    throw new ConfigError("limits", "not applied when the `admit` or `admission` option is given; put them in that admission instead");
  }
  if (options.now !== undefined && options.admission) {
    throw new ConfigError("now", "not applied to a given `admission`, which keeps its own clock; pass the clock to its constructor instead");
  }
  // This looks at the tokens once, and a liveTokens list can change later:
  // its check then warns by itself, now that it knows of the rows.
  if (options.tokens !== undefined && hasWildcard(c)) RESTRICTIONS.get(options.tokens)?.wildcard?.(always);
  const warning = wildcardWarning("standalonePolicy", c, options.tokens);
  if (warning !== undefined) {
    const sink = options.warn ?? consoleWarn;
    let sinks = WARNED.get(config);
    if (sinks === undefined) WARNED.set(config, (sinks = new WeakMap()));
    let sent = sinks.get(sink);
    if (sent === undefined) sinks.set(sink, (sent = new Set()));
    if (!sent.has(warning)) {
      sent.add(warning);
      sink(warning);
    }
  }
  const now = options.now ?? wallClock;
  const admission =
    options.admission === false
      ? undefined
      : (options.admission ?? (options.admit ? undefined : new Admission(limitsOf(c, options.hosted), now)));
  return {
    now,
    ...rulesOf(c),
    admit: options.admit ?? (admission ? (request) => admission.admit(request) : admitAll),
    admission,
  };
}

/**
 * Options for livePolicy. Those of standalonePolicy, without the two that
 * take the limits out of the config: a new config could not change them.
 * Given one all the same, livePolicy throws a ConfigError.
 */
export type LivePolicyOptions = Omit<PolicyOptions, "admit" | "admission">;

/** A standalone policy whose config can be replaced while the host runs. */
export interface LivePolicy {
  /**
   * For BoardHost's `policy` option: the policy of one board, over the
   * config in force. Each board has limits of its own, counted apart, and
   * keeps its counts if it is opened again.
   */
  readonly policy: (board: string) => Policy & { admission: Admission };
  /**
   * Put another config in force, in place of the whole one before: edges,
   * approval, limits and peers together, on every board, before this
   * returns. A malformed one throws a ConfigError and changes nothing. A
   * member the config leaves out has its default, as in a first config.
   *
   * It counts for every call a board has not begun. What the boards have
   * taken stays: messages, claims with their leases, open wake streams. New
   * limits hand out no fresh allowance (Admission.replace).
   *
   * A policy must not change in the middle of a write (spec section 12.5),
   * so a call from inside one, by a signer or a policy function of your own,
   * throws an Error and changes nothing.
   */
  replace(config: StandaloneConfig): void;
}

/** Throws for an option that would keep a new config from changing the limits. */
function refuseFixed(by: string, options: LivePolicyOptions): void {
  // The type leaves these out, but a variable of type PolicyOptions still carries them here.
  const { admit, admission }: PolicyOptions = options;
  if (admit !== undefined || admission !== undefined) {
    throw new ConfigError(admit !== undefined ? "admit" : "admission", `not taken by ${by}, since a new config could not change it; put the limits in the config's \`limits\` instead`);
  }
}

/**
 * standalonePolicy over a config that can be replaced. The first config is
 * held to the same rules, so a malformed one throws here. Hand out `policy`
 * and keep `replace` for the code that may change the rules.
 *
 * `warn` hears of subject `*` rows as in standalonePolicy: in the first
 * config, and in a later one that has such a row which the config before it
 * did not. With liveTokens' check as `tokens`, a new token list that makes
 * the rows in force unsafe is told by that check.
 */
export function livePolicy(config: StandaloneConfig, options: LivePolicyOptions = {}): LivePolicy {
  refuseFixed("livePolicy", options);
  const { wildcard, ...live } = replaceable(config, options);
  if (options.tokens !== undefined) RESTRICTIONS.get(options.tokens)?.wildcard?.(wildcard);
  return live;
}

/** What livePolicy gives, and whether the config in force has a subject `*` row. The token check is not told to ask that. */
function replaceable(config: StandaloneConfig, options: LivePolicyOptions): LivePolicy & { wildcard(): boolean } {
  const read = (value: StandaloneConfig) => {
    const c = parseConfig(value);
    return { config: c, limits: limitsOf(c, options.hosted), ...rulesOf(c) };
  };
  let current = read(config);
  const now = options.now ?? wallClock;
  const sink = options.warn ?? consoleWarn;
  /** By board, to change them all. A board that has left the host keeps its own, for when it comes back. */
  const admissions = new Map<string, Admission>();

  const warning = wildcardWarning("livePolicy", current.config, options.tokens);
  if (warning !== undefined) sink(warning);

  return {
    policy(board) {
      let admission = admissions.get(board);
      if (admission === undefined) admissions.set(board, (admission = new Admission(current.limits, now)));
      const own = admission;
      const edge: EdgeCheck = (sender, recipient, action) => current.edge(sender, recipient, action);
      edge.list = (agent) => current.edge.list?.(agent);
      // The host takes these functions once, when it opens the board.
      return {
        now,
        edge,
        admit: (request) => own.admit(request),
        approve: (stored) => current.approve(stored),
        peer: (machine, agent) => current.peer(machine, agent),
        admission: own,
      };
    },
    replace(value) {
      if (inWrite()) {
        throw new Error("livePolicy: replace was called in the middle of a write, by a policy function or a signer. Nothing has changed; call it once the write is over.");
      }
      const next = read(value);
      const before = new Set(current.config.edges.map((e) => key(e.subject, e.action, e.resource)));
      for (const admission of admissions.values()) admission.replace(next.limits);
      current = next;
      if (!next.config.edges.some((e) => e.subject === "*" && !before.has(key(e.subject, e.action, e.resource)))) return;
      const brought = wildcardWarning("livePolicy", next.config, options.tokens);
      if (brought === undefined) return;
      try {
        sink(brought);
      } catch {
        // The config is in force: a broken sink must not make it look refused.
      }
    },
    wildcard: () => hasWildcard(current.config),
  };
}

/** Options for storedPolicy: those of livePolicy, and how old a read may be. */
export type StoredPolicyOptions = LivePolicyOptions & {
  /**
   * How old the last read may be when a call comes, in milliseconds.
   * Default 30,000. 0 reads at every call.
   */
  maxAgeMs?: number;
};

/**
 * For boardObject's `policy` on the Durable Object host: a policy whose
 * config is kept in a store, as the text that loadConfig reads, and can
 * change without a deploy. `read` gets the board id and the environment and
 * gives the text, so boards may share one config or each have their own.
 *
 * Each board object has a livePolicy of its own and asks `read` again when a
 * call comes and its last read is older than `maxAgeMs`. A config is taken
 * whole or not at all: if a read fails, or the text has a mistake, the last
 * good config that the board has read stays in force. A board that never had
 * one does not open.
 *
 * `warn` hears of subject `*` rows as in livePolicy, but hears each distinct
 * message once, however many boards open the config and however often.
 */
export function storedPolicy<Env>(read: PolicySource<Env>["read"], options: StoredPolicyOptions = {}): PolicySource<Env> {
  // Now, not at the first board.
  refuseFixed("storedPolicy", options);
  const { maxAgeMs, ...rest } = options;
  const sink = options.warn ?? consoleWarn;
  const sent = new Set<string>();
  const warn: Warn = (message) => {
    if (sent.has(message)) return;
    sent.add(message);
    try {
      sink(message);
    } catch {
      // A broken sink must not make a good config look refused.
    }
  };
  /**
   * The boards whose config has a subject `*` row, by the last word of each.
   * An object goes without a word, and the token check keeps what it is
   * given. So it gets one function for all boards, not one at each opening.
   * Undefined when there is no check that asks.
   */
  let wildcards: Set<string> | undefined;
  const restriction = options.tokens && RESTRICTIONS.get(options.tokens);
  if (restriction?.wildcard !== undefined) {
    const boards = (wildcards = new Set<string>());
    restriction.wildcard(() => boards.size > 0);
  }
  return {
    read,
    open(text, board) {
      const live = replaceable(loadConfig(text), { ...rest, warn });
      const note = () => void (live.wildcard() ? wildcards?.add(board) : wildcards?.delete(board));
      note();
      return {
        policy: live.policy(board),
        replace(next) {
          live.replace(loadConfig(next));
          note();
        },
      };
    },
    ...(maxAgeMs !== undefined && { maxAgeMs }),
  };
}
