// Edge-kind policy, admission and approval gate defaults (spec/v1.md
// section 14), read from a plain JSON config. Every call is synchronous and
// does no I/O: the core makes them inside the write transaction. No Bun or
// Workers APIs, so both hosts run this file unchanged.

import type { Policy } from "@caravanserai/core/board";
import { parse, PlainJsonError } from "@caravanserai/jcs";
import { isAgentId } from "./tokens";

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
  const o = object(value, "config", ["edges", "approval"], ["edges"]);
  const edges = array(o.edges, "edges").map((r, i) => rule(r, `edges[${i}]`));
  // An absent approval (or one left undefined in code) allows every kind.
  if (o.approval === undefined) return { edges };
  const a = object(o.approval, "approval", ["deny"], []);
  return { edges, approval: "deny" in a ? { deny: denyList(a.deny, "approval.deny") } : {} };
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
      // The strict parser names no position; JSON.parse does.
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
export type AccessEvaluator = (request: AccessRequest) => { decision: boolean };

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
 * no row allows, and any request of unexpected shape, is denied.
 */
export function configEvaluator(rules: EdgeRule[]): AccessEvaluator {
  const rows = new Set(parseConfig({ edges: rules }).edges.map((r) => key(r.subject, r.action.slice(5), r.resource)));
  return (request) => {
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
}

/**
 * The core's `edge(sender, recipient, action)` call as an AuthZEN request:
 * subject `sender`, action `send:<action>`, resource `recipient`. Adds no
 * implied edges: the core does that (section 5.4). A throwing evaluator, or
 * a decision that is not `true`, denies.
 */
export function edgePolicy(evaluate: AccessEvaluator): Policy["edge"] {
  return (sender, recipient, action) => {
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

/** The admission default: admit everything. Quotas are THE-1934. */
export const admitAll: Policy["admit"] = (_sender: string, _kind: string) => undefined;

/**
 * The standalone policy: config edges, the config approval gate, admit-all
 * admission (unless `admit` is given) and the wall clock (unless `now` is).
 * The config is validated again here, so one built in code is held to the
 * same rules as one read from a file.
 */
export function standalonePolicy(config: StandaloneConfig, options: { now?: () => number; admit?: Policy["admit"] } = {}): Policy {
  const c = parseConfig(config);
  return {
    now: options.now ?? (() => Date.now()),
    edge: edgePolicy(configEvaluator(c.edges)),
    admit: options.admit ?? admitAll,
    approve: approvalGate(c.approval),
  };
}
