// Token check defaults (spec/v1.md section 14, section 7 step 1): a bearer
// token becomes an agent_id or is refused. Two sources, for solo use and for
// any OAuth issuer, and adapters for the Bun and Worker hosts. WebCrypto,
// fetch, jose and our own JSON parser only, so the same code runs in Bun and
// in Workers.
//
// Every check refuses a subject outside the agent_id grammar of section 2,
// `@board` included. A refusal resolves to undefined; an error the token is
// not to blame for (an unreachable JWKS or revocation list) is thrown, so a
// host can fail closed with a server error rather than tell the client its
// token is bad. Tokens are never logged, and an error about a token list or a
// revocation list quotes nothing from it: someone may have pasted a token
// where its hash belongs.

import { parse, PlainJsonError, type Reason } from "@caravanserai/jcs";
import { createLocalJWKSet, createRemoteJWKSet, errors, type JSONWebKeySet, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";
import { type Restriction, RESTRICTIONS } from "./restriction";

/** The spec's agent_id grammar (section 2). `@board` and other board names never match. */
const AGENT_ID = /^[A-Za-z0-9._:/+-][A-Za-z0-9._:@/+-]{0,255}$/;
/** A board id: a 26-char Crockford ULID, as in the Worker's BOARD_PATH. */
const BOARD_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** The MCP endpoint, under a board's address. */
const MCP_PATH = "/mcp";
/** The path of a board resource: `https://{host}/boards/{board}`, or the address of its MCP endpoint, `/mcp` under it. */
const RESOURCE_PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})(?:\/mcp)?$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** True for a string in the agent_id grammar. False for `@board`. */
export function isAgentId(value: unknown): value is string {
  return typeof value === "string" && AGENT_ID.test(value);
}

/** What a token check verified. */
export interface Verified {
  /** The agent id the token speaks for. */
  agent: string;
  /** Absolute expiry, seconds since the Unix epoch. A wake stream closes then, and on the Bun host an `inbox` call that waits ends without a page. */
  expiresAt?: number;
  /** The only boards the token was accepted for. Absent: every board. */
  boards?: readonly string[];
  /** From a check whose list can be replaced (liveTokens, or jwtTokens with liveRevocations): whether the token is still good. */
  standing?: TokenStanding;
}

/**
 * What a check says of a token after it accepted it, so that the Bun host
 * can close a wake stream, and end the wait of an `inbox` call, whose token
 * was revoked. It holds the token's hash, never the token.
 */
export interface TokenStanding {
  /** What the check verifies for the token now, or undefined once it would refuse it or name another agent. */
  current(): Verified | undefined;
  /** Call `listener` after each change that can alter `current`. Returns the unsubscribe function. */
  onChange(listener: () => void): () => void;
  /**
   * The `expiresAt` of the answer this came with. Where the answer names
   * another, a check around this one set it, and it holds as the latest end.
   */
  expiresAt?: number;
}

/**
 * The token check (section 14): what it verified for a bearer token, or
 * undefined to refuse. `resource` is the board resource the token was
 * presented to, when the host knows it. Rejects only for failures the token
 * is not to blame for. A check that wraps another passes its result on
 * whole: one that answers with the agent id alone says the token never
 * expires, is never revoked and is good for every board.
 */
export type TokenCheck = (token: string, resource?: string) => Promise<string | Verified | undefined>;

function tokenCheck(check: TokenCheck, restriction: Restriction): TokenCheck {
  RESTRICTIONS.set(check, restriction);
  return check;
}

/**
 * Whether a check accepts a token only for the boards it was issued for, so
 * a subject `*` policy row grants only that board's tokens (threat model
 * F-05). True for static tokens that all name `boards`, and for JWT checks
 * with no fallback `audience` (every token's `aud` must name the board).
 * For a liveTokens check, the answer is for the list now in force.
 * Undefined for staticTokens over a function, whose list is not known
 * before a check asks for it, and for a check not built here.
 */
export function boardRestricted(check: TokenCheck): boolean | undefined {
  return RESTRICTIONS.get(check)?.restricted();
}

/** Where warnings go. Default: console.warn. Never given a token. */
export type Warn = (message: string) => void;

const consoleWarn: Warn = (message) => console.warn(message);

/** For a list that is in force: a broken sink must not make it look refused. */
function safely(warn: Warn): Warn {
  return (message) => {
    try {
      warn(message);
    } catch {
      // Nobody is left to tell.
    }
  };
}

/** Who hears that the list of `name` was replaced. */
class Listeners {
  readonly #all = new Set<() => void>();
  readonly #name: string;
  readonly #warn: Warn;

  constructor(name: string, warn: Warn) {
    this.#name = name;
    this.#warn = warn;
  }

  /** Returns the unsubscribe function. */
  add(listener: () => void): () => void {
    // Its own entry, so one function may listen twice.
    const entry = () => listener();
    this.#all.add(entry);
    return () => void this.#all.delete(entry);
  }

  tell(): void {
    for (const listener of [...this.#all]) {
      try {
        listener();
      } catch {
        // Its error is not quoted: what it holds is unknown here.
        this.#warn(`${this.#name}: a listener given to onChange threw, so what it guards may still be open. The new list is in force.`);
      }
    }
  }
}

/** The board id of a board resource URL, or undefined if it is not one. */
function resourceBoard(resource: string): string | undefined {
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return undefined;
  }
  return RESOURCE_PATH.exec(url.pathname)?.[1];
}

/**
 * The audiences that are good at a board resource: its own, and at the MCP
 * endpoint also the board's. A token for the MCP endpoint is good nowhere else.
 */
function audiencesOf(resource: string): string[] {
  return resource.endsWith(MCP_PATH) ? [resource, resource.slice(0, -MCP_PATH.length)] : [resource];
}

/**
 * The boards a token without a resource was accepted for: those named by
 * the configured audiences its `aud` holds. Undefined, for no restriction,
 * when one of those audiences is not a board resource.
 */
function audienceBoards(configured: string | string[], aud: unknown): string[] | undefined {
  const matched = [configured].flat().filter((a) => [aud].flat().includes(a)).map(resourceBoard);
  // Once each: a board's two addresses name one board.
  return matched.some((board) => board === undefined) ? undefined : ([...new Set(matched)] as string[]);
}

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function unhex(value: string): Uint8Array {
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function sha256(token: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
}

/** The SHA-256 of a token as 64 lowercase hex digits: the `sha256` of a StaticToken. */
export async function hashToken(token: string): Promise<string> {
  return hex(await sha256(token));
}

/** One entry of a static token list. Holds the token's hash, never the token. */
export interface StaticToken {
  /** The agent id the token speaks for. */
  agent: string;
  /** SHA-256 of the token, 64 lowercase hex digits (see hashToken). */
  sha256: string;
  /** If set, the only board ids the token is valid for. */
  boards?: string[];
  /**
   * If set, when the token stops being valid: whole milliseconds since the
   * Unix epoch, as every time in the spec (section 2). Not seconds, as a
   * JWT's `exp` and `Verified.expiresAt` are.
   */
  expires_at?: number;
}

const ENTRY_MEMBERS: ReadonlySet<PropertyKey> = new Set(["agent", "sha256", "boards", "expires_at"]);

/**
 * The years 2001 to 9999 in milliseconds. A time of today in seconds is
 * below them, and would read as long past: a token has expired, and a
 * revocation refuses nothing. One in microseconds is above, and would read
 * as never.
 */
const TIME_MIN = 1_000_000_000_000;
const TIME_MAX = 253_402_300_799_999;

/** Whether `value` is a time as the lists have them. */
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= TIME_MIN && value <= TIME_MAX;
}

/** Plain objects only: another prototype can hold members that are not the entry's own. */
function isPlain(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function tokenEntry(value: unknown, i: number): StaticToken {
  const refuse = (reason: string) => new TypeError(`static token ${i}: ${reason}`);
  if (!isPlain(value)) throw refuse("must be an object");
  // An ignored member could be a misspelt `boards`, and the token then good for every board.
  if (!Reflect.ownKeys(value).every((k) => ENTRY_MEMBERS.has(k))) {
    throw refuse("unknown member; an entry has only agent, sha256, boards and expires_at");
  }
  // Read each member once: what is checked is what is returned.
  const { agent, sha256, boards, expires_at } = value;
  if (!isAgentId(agent)) throw refuse("agent is not an agent_id");
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) throw refuse("sha256 must be 64 lowercase hex digits");
  const entry: StaticToken = { agent, sha256 };
  if (boards !== undefined) {
    if (!Array.isArray(boards)) throw refuse("boards must be an array");
    entry.boards = Array.from(boards, (board: unknown) => {
      if (typeof board !== "string" || !BOARD_ID.test(board)) throw refuse("bad board id");
      return board;
    });
  }
  if (expires_at !== undefined) {
    if (!isTime(expires_at)) throw refuse("expires_at must be whole milliseconds since the Unix epoch");
    entry.expires_at = expires_at;
  }
  return entry;
}

/**
 * Validate a static token list strictly and return a fresh copy. Throws a
 * TypeError that names the entry by its index, from 0, for an entry that is
 * not a plain object, an unknown member, an agent outside the grammar, a
 * malformed or duplicate hash, a bad board id, or an `expires_at` that is
 * not whole milliseconds. So a misspelt `boards` never silently makes a
 * token good for every board. The message quotes nothing from the list.
 */
export function parseTokens(value: unknown): StaticToken[] {
  if (!Array.isArray(value)) throw new TypeError("static token list: must be an array");
  const seen = new Set<string>();
  // Array.from also visits the holes of a sparse array, which are no entries.
  return Array.from(value, (v: unknown, i) => {
    const entry = tokenEntry(v, i);
    if (seen.has(entry.sha256)) throw new TypeError(`static token ${i}: duplicate sha256`);
    seen.add(entry.sha256);
    return entry;
  });
}

/** Why text did not parse, in words that quote none of it. */
function parseFailure(reason: Reason): string {
  switch (reason) {
    case "duplicate_name":
      return "a member name appears twice in one object";
    case "lone_surrogate":
      return "a string has half of a surrogate pair";
    case "too_deep":
      return "arrays and objects are nested too deep";
    case "not_finite":
      return "a number is too large";
    default:
      return "not valid JSON";
  }
}

/** The value of a list file's text. `what` names the list in the SyntaxError. */
function parseText(text: string, what: string): unknown {
  try {
    return parse(text);
  } catch (e) {
    if (!(e instanceof PlainJsonError)) throw e;
    const line = e.offset === undefined ? "" : `, line ${text.slice(0, e.offset).split(/\r\n|\r|\n/).length}`;
    throw new SyntaxError(`${what}: ${parseFailure(e.reason)}${line}`);
  }
}

/**
 * Parse the text of a token list file, then parseTokens. The parser refuses
 * duplicate member names, where JSON.parse would silently keep the last one,
 * the last of two `boards` say. Text that does not parse throws a
 * SyntaxError with the reason and the line. Unlike JSON.parse's, its message
 * quotes nothing from the text.
 */
export function loadTokens(text: string): StaticToken[] {
  return parseTokens(parseText(text, "static token list"));
}

/** One entry in the form the checks use. */
interface Row extends StaticToken {
  hash: Uint8Array;
}

/** A list in force: its entries in order, and by hash. Never changed, only replaced. */
interface Table {
  rows: readonly Row[];
  byHash: ReadonlyMap<string, Row>;
}

/** Validates, as parseTokens does. */
function tableOf(entries: StaticToken[]): Table {
  const rows = parseTokens(entries).map((entry) => ({ ...entry, hash: unhex(entry.sha256) }));
  return { rows, byHash: new Map(rows.map((row) => [row.sha256, row])) };
}

/** Whether a list has a token that is good for every board. */
const hasUnbound = ({ rows }: Table) => rows.some((row) => row.boards === undefined);

/** Whether a list accepts tokens only for boards it names. An empty one does not show it. */
const allBound = (table: Table) => table.rows.length > 0 && !hasUnbound(table);

/** The entry of a presented token. */
function find({ rows }: Table, presented: Uint8Array): Row | undefined {
  // Visit every entry and every byte: no early exit, no === on secrets.
  let found = -1;
  for (let i = 0; i < rows.length; i++) {
    const hash = rows[i]!.hash;
    let diff = 0;
    for (let j = 0; j < hash.length; j++) diff |= hash[j]! ^ presented[j]!;
    // Hashes are unique, so at most one entry matches.
    found = diff === 0 ? i : found;
  }
  return rows[found];
}

/** What an entry verifies at a resource now, or undefined to refuse. */
function accept(row: Row, resource: string | undefined): Verified | undefined {
  if (row.expires_at !== undefined && Date.now() >= row.expires_at) return undefined;
  if (row.boards !== undefined) {
    // Fail closed: a board-restricted token needs to know the board.
    if (resource === undefined) return undefined;
    const board = resourceBoard(resource);
    if (board === undefined || !row.boards.includes(board)) return undefined;
  }
  return { agent: row.agent, ...(row.expires_at !== undefined && { expiresAt: row.expires_at / 1000 }) };
}

/**
 * A token check over a static list, for solo use. The list holds hashes only,
 * so the file it comes from is not a secret. A presented token is hashed and
 * compared with every entry in constant time. Throws on a malformed list, as
 * parseTokens does, and works on a copy. Read a list from a file with
 * loadTokens. A token restricted to `boards` is refused when the host gives
 * no resource, and one with `expires_at` from that moment on.
 *
 * The list can also be a function that gives it, for one kept where a host
 * of many processes can read it (the Durable Object host). It is asked at
 * every check, so the list it gives decides from the next request on. If it
 * throws, takes more than 5 seconds, or gives anything but a well-formed
 * list, the check rejects, so the host answers 503 and lets nobody in. An
 * empty list is a good one, and refuses everyone. A wake stream of the Bun
 * host then lasts until the token's `expires_at`, and an `inbox` call that
 * waits is refused only at the end of its wait: for a list that changes
 * while that host runs, see liveTokens.
 */
export function staticTokens(entries: StaticToken[] | (() => StaticToken[] | Promise<StaticToken[]>)): TokenCheck {
  if (typeof entries === "function") {
    return tokenCheck(
      async (token, resource) => {
        if (typeof token !== "string" || token.length === 0) return undefined;
        const presented = await sha256(token);
        const table = tableOf((await askList("staticTokens: the function", entries)) as StaticToken[]);
        // Judged after the list has come, which can take a while.
        const row = find(table, presented);
        return row && accept(row, resource);
      },
      { restricted: () => undefined },
    );
  }
  const table = tableOf(entries);
  return tokenCheck(
    async (token, resource) => {
      if (typeof token !== "string" || token.length === 0) return undefined;
      const row = find(table, await sha256(token));
      return row && accept(row, resource);
    },
    { restricted: () => allBound(table) },
  );
}

/** A static token list that can be replaced while the host runs. */
export interface LiveTokens {
  /** The token check over the list in force: for `authenticate`, and for the `tokens` of standalonePolicy or livePolicy. */
  readonly check: TokenCheck;
  /**
   * Put another list in force, in place of the whole one before. A malformed
   * list throws, as in staticTokens, and changes nothing. Otherwise the new
   * list decides on every token from here on, and then, before this returns,
   * each open wake stream of the Bun host whose token it does not accept is
   * closed with 4401, and the wait of each `inbox` call with such a token
   * ends: it gets no page. An empty list refuses everyone. Any other call
   * whose token was accepted before may still finish.
   */
  replace(entries: StaticToken[]): void;
}

/**
 * staticTokens over a list that can be replaced. The first list is held to
 * the same rules, so a malformed one throws here. Hand out `check` and keep
 * `replace` for the code that may change who gets in.
 *
 * `warn` hears of a new list that breaks what a policy with subject `*`
 * rows relies on: such rows are safe only while every token names its
 * `boards` (threat model F-05). A policy looks at that when its rows come
 * in force, so it cannot say it of a later list.
 */
export function liveTokens(entries: StaticToken[], options: { warn?: Warn } = {}): LiveTokens {
  let table = tableOf(entries);
  const wildcards = new Set<() => boolean>();
  const warn = safely(options.warn ?? consoleWarn);
  const listeners = new Listeners("liveTokens", warn);

  /** The standing of the token of `row`, which the check accepted at `resource` with `expiresAt`. */
  const standing = ({ agent, sha256 }: Row, resource: string | undefined, expiresAt: number | undefined): TokenStanding => ({
    ...(expiresAt !== undefined && { expiresAt }),
    current() {
      const row = table.byHash.get(sha256);
      return row?.agent === agent ? accept(row, resource) : undefined;
    },
    onChange: (listener) => listeners.add(listener),
  });

  const check = tokenCheck(
    async (token, resource) => {
      if (typeof token !== "string" || token.length === 0) return undefined;
      const presented = await sha256(token);
      // Read after the wait: a list replaced meanwhile decides.
      const row = find(table, presented);
      const verified = row && accept(row, resource);
      return verified && { ...verified, standing: standing(row!, resource, verified.expiresAt) };
    },
    { restricted: () => allBound(table), wildcard: (inForce) => void wildcards.add(inForce) },
  );

  return {
    check,
    replace(next) {
      const before = table;
      table = tableOf(next);
      listeners.tell();
      if (hasUnbound(table) && !hasUnbound(before) && [...wildcards].some((inForce) => inForce())) {
        warn(
          "liveTokens: the new list has tokens without `boards`, and a policy built with this check has rows with subject \"*\", which now grant those tokens on every board. " +
            'Use "*" only with static tokens that all name `boards` (threat model F-05).',
        );
      }
    },
  };
}

/**
 * One rule of a revocation list: a single JWT by its hash, or every JWT of
 * an agent issued before a moment. Holds no token.
 */
export type Revocation = RevokedJwt | RevokedAgent;

export interface RevokedJwt {
  /** SHA-256 of the JWT without its signature, 64 lowercase hex digits (see hashJwt). */
  jwt_sha256: string;
}

export interface RevokedAgent {
  /** The agent id the check reads from the token. */
  agent: string;
  /**
   * Refuses the agent's JWTs whose `iat` is before this, and those without
   * an `iat`: whole milliseconds since the Unix epoch, as every time in the
   * spec (section 2). It may be in the future.
   */
  issued_before: number;
}

/** Three parts, the first two in base64url: a token with `Bearer ` or a quote in front is not one. */
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[^.]+$/;

/** The hash of what a JWT's signature covers: its text before the last dot. */
const hashSigned = (jwt: string) => hashToken(jwt.slice(0, jwt.lastIndexOf(".")));

/**
 * The hash a revocation list names a JWT by: the SHA-256, as 64 lowercase
 * hex digits, of its text before the last dot. Not of the whole token, as
 * hashToken makes: whoever holds a JWT can write its signature in other
 * ways that verify too, but cannot change what is signed. Rejects with a
 * TypeError, which does not quote it, for text that is not a JWT: three
 * parts joined by dots, with nothing around them.
 */
export async function hashJwt(token: string): Promise<string> {
  if (typeof token !== "string" || !JWT.test(token)) throw new TypeError("hashJwt: not a JWT of three parts joined by dots");
  return hashSigned(token);
}

function revocation(value: unknown, i: number): Revocation {
  const refuse = (reason: string) => new TypeError(`revocation ${i}: ${reason}`);
  if (!isPlain(value)) throw refuse("must be an object");
  // The names first, then each value once: what is checked is what is returned.
  const names = Reflect.ownKeys(value);
  const only = (...members: string[]) => names.length === members.length && members.every((m) => names.includes(m));
  if (only("jwt_sha256")) {
    const { jwt_sha256 } = value;
    if (typeof jwt_sha256 !== "string" || !SHA256_HEX.test(jwt_sha256)) throw refuse("jwt_sha256 must be 64 lowercase hex digits");
    return { jwt_sha256 };
  }
  // An ignored member could be a misspelt one, and the rule then not the one that was meant.
  if (!only("agent", "issued_before")) throw refuse("must have either jwt_sha256, or agent and issued_before, and no other member");
  const { agent, issued_before } = value;
  if (!isAgentId(agent)) throw refuse("agent is not an agent_id");
  if (!isTime(issued_before)) throw refuse("issued_before must be whole milliseconds since the Unix epoch");
  return { agent, issued_before };
}

/** Validates strictly, and returns a fresh copy. Rules may repeat: each one counts. */
function parseRevocations(value: unknown): Revocation[] {
  if (!Array.isArray(value)) throw new TypeError("revocation list: must be an array");
  // Array.from also visits the holes of a sparse array, which are no rules.
  return Array.from(value, revocation);
}

/**
 * Parse the text of a revocation list file. As strict as loadTokens: text
 * that does not parse, or has a member name twice, throws a SyntaxError
 * with the reason and the line, and a bad rule a TypeError with its index,
 * from 0. Neither quotes the text. Rules may repeat: each one counts.
 */
export function loadRevocations(text: string): Revocation[] {
  return parseRevocations(parseText(text, "revocation list"));
}

/** What a rule is tested against: what the check knows of a JWT that verified. Holds no token. */
export interface RevocableJwt {
  agent: string;
  /** See hashJwt. */
  jwt_sha256: string;
  /** The JWT's `iat`, in seconds. Absent when it has none. */
  iat?: number;
}

/** The test that a list makes of a JWT. Validates the list, as parseRevocations does. */
function rulesOf(entries: unknown): (jwt: RevocableJwt) => boolean {
  const jwts = new Set<string>();
  /** The latest `issued_before` of each agent. */
  const before = new Map<string, number>();
  for (const rule of parseRevocations(entries)) {
    if ("jwt_sha256" in rule) jwts.add(rule.jwt_sha256);
    else before.set(rule.agent, Math.max(rule.issued_before, before.get(rule.agent) ?? 0));
  }
  // A plain lookup will do, unlike for static tokens: a match only refuses.
  return ({ agent, jwt_sha256, iat }) => {
    if (jwts.has(jwt_sha256)) return true;
    const time = before.get(agent);
    // Without an `iat`, nothing shows that the token is new enough.
    return time !== undefined && !(iat !== undefined && iat * 1000 >= time);
  };
}

/** The rules in force, for jwtTokens. Made by liveRevocations. */
export interface RevocationList {
  /** Whether a rule refuses this JWT now. */
  revokes(jwt: RevocableJwt): boolean;
  /** Call `listener` after each change. Returns the unsubscribe function. */
  onChange(listener: () => void): () => void;
}

/** A revocation list that can be replaced while the host runs. */
export interface LiveRevocations {
  /** For the `revocations` of jwtTokens. One list may serve several checks. */
  readonly list: RevocationList;
  /**
   * Put another list in force, in place of the whole one before. A list with
   * a mistake throws and changes nothing. Otherwise the new list decides on
   * every JWT from here on, and then, before this returns, each open wake
   * stream of the Bun host whose JWT it refuses is closed with 4401, and the
   * wait of each `inbox` call with such a JWT ends: it gets no page. A rule
   * that is left out lets its tokens in again, if they have not expired. Any
   * other call whose token was accepted before may still finish.
   */
  replace(entries: Revocation[]): void;
}

/**
 * A revocation list to replace while the host runs. The first list is held
 * to the same rules, so one with a mistake throws here. `warn` hears of a
 * listener that failed when the list was replaced.
 */
export function liveRevocations(entries: Revocation[], options: { warn?: Warn } = {}): LiveRevocations {
  let revokes = rulesOf(entries);
  const listeners = new Listeners("liveRevocations", safely(options.warn ?? consoleWarn));
  return {
    list: {
      revokes: (jwt) => revokes(jwt),
      onChange: (listener) => listeners.add(listener),
    },
    replace(next) {
      revokes = rulesOf(next);
      listeners.tell();
    },
  };
}

/** How long a function may take to give the list: as long as jose lets a JWKS fetch take. */
const LIST_TIMEOUT_MS = 5_000;

/** The list the function `name` gives, or a rejection: also when it hangs, since the client would then get no answer at all. */
async function askList(name: string, give: () => unknown): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} gave no list within ${LIST_TIMEOUT_MS / 1000} seconds`)), LIST_TIMEOUT_MS);
  });
  try {
    // The race goes on listening to the one that lost, so a failure after the limit is no unhandled rejection.
    return await Promise.race([(async () => give())(), late]);
  } finally {
    clearTimeout(timer!);
  }
}

/** Asymmetric signature algorithms only: never `none`, never HS*. */
const DEFAULT_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA", "Ed25519"];

export interface JwtTokensOptions {
  /** Expected `iss`, compared exactly. */
  issuer: string;
  /** The issuer's keys: a JWKS URL (fetched and cached) or the set itself. */
  jwks: URL | JSONWebKeySet;
  /**
   * Expected `aud` when the host gives no resource. With a resource, the
   * token's `aud` must include the resource instead (RFC 8707). Where the
   * resource is a board's MCP endpoint, `https://{host}/boards/{board}/mcp`,
   * the board's own address will do too. With neither, every token is
   * refused. A token accepted for a fallback audience that is a board
   * resource, in either form, acts on that board only.
   */
  audience?: string | string[];
  /** Accepted `alg` values. Default: asymmetric algorithms. `none` and HS* are refused. */
  algorithms?: string[];
  /**
   * The claim holding the agent id. Default `sub`. It MUST be a claim the
   * issuer sets and the user cannot change: the agent id decides which edges
   * apply, so a claim like `preferred_username` or an unverified `email`
   * lets a user pick an agent id and its edges (threat model F-04). Any
   * claim but `sub` logs a warning when the check is built.
   */
  agentClaim?: string;
  /** Leeway for `exp` and `nbf`, in seconds or a jose duration string. None for `revocations`. */
  clockTolerance?: number | string;
  /**
   * JWTs to refuse before their `exp`: a list, the `list` of
   * liveRevocations, or a function that gives the list. A function is asked
   * at every check of a JWT that is otherwise good. If it throws, takes more
   * than 5 seconds, or gives anything but a well-formed list, the check
   * rejects, so the host answers 503 and lets nobody in. Only with
   * liveRevocations are open wake streams closed, and waits of `inbox` calls
   * ended, at once; with a function a stream lasts until the token's `exp`,
   * and a wait is refused at its end. Leave the member out for no list: one that is
   * there but undefined throws, as it is likely a slip.
   */
  revocations?: Revocation[] | RevocationList | (() => Revocation[] | Promise<Revocation[]>);
  /** Where load-time warnings go. Default: console.warn. */
  warn?: Warn;
}

/**
 * jose errors that mean the token itself is bad: refuse it. Everything else
 * (a JWKS fetch that failed, timed out, or returned something that is not
 * a key set, and any non-jose error) is thrown.
 */
const TOKEN_ERRORS: ReadonlySet<string> = new Set([
  errors.JWTClaimValidationFailed.code,
  errors.JWTExpired.code,
  errors.JWTInvalid.code,
  errors.JWSInvalid.code,
  errors.JWSSignatureVerificationFailed.code,
  errors.JOSEAlgNotAllowed.code,
  errors.JOSENotSupported.code,
  errors.JWKSNoMatchingKey.code,
]);

/** What a verified token gets from `revocations`: its answer, with a standing if the list can say more later, or undefined. */
type AskRevocations = (jwt: RevocableJwt, answer: Verified) => Verified | undefined | Promise<Verified | undefined>;

/** The `revocations` option as one question. Throws for a value of another type, and for a list with a mistake. */
function revocationsOf(options: JwtTokensOptions): AskRevocations | undefined {
  if (!("revocations" in options)) return undefined;
  const given: unknown = options.revocations;
  if (typeof given === "function") {
    return async (jwt, answer) => (rulesOf(await askList("jwtTokens: the revocations function", given as () => unknown))(jwt) ? undefined : answer);
  }
  const list = Array.isArray(given) ? liveRevocations(given).list : (given as RevocationList | null | undefined);
  if (typeof list?.revokes !== "function" || typeof list.onChange !== "function") {
    // Undefined too: `revoked.check` for `revoked.list` would else mean no list at all.
    throw new TypeError("revocations must be a list, the list of liveRevocations, or a function that gives a list");
  }
  return (jwt, answer) => {
    if (list.revokes(jwt)) return undefined;
    const standing: TokenStanding = {
      ...(answer.expiresAt !== undefined && { expiresAt: answer.expiresAt }),
      current: () => (list.revokes(jwt) ? undefined : answer),
      onChange: (listener) => list.onChange(listener),
    };
    return { ...answer, standing };
  };
}

/**
 * A token check for any OAuth issuer that issues JWT access tokens. Verifies
 * signature, `iss`, `exp` (required) and `aud`, reads the agent id from
 * `agentClaim`, and then asks `revocations`, if given. Resolves undefined for
 * an invalid or revoked token; rejects when the JWKS cannot be fetched or is
 * not a key set, or when the revocation list fails, so the Worker answers 503
 * rather than 401.
 */
export function jwtTokens(options: JwtTokensOptions): TokenCheck {
  if (typeof options.issuer !== "string" || options.issuer.length === 0) throw new TypeError("issuer is required");
  // A copy: the caller changing its array later must not let HS* in.
  const algorithms = Object.freeze([...(options.algorithms ?? DEFAULT_ALGORITHMS)]);
  if (algorithms.length === 0) throw new TypeError("algorithms must not be empty");
  for (const alg of algorithms) {
    if (alg === "none" || /^HS/i.test(alg)) throw new TypeError(`algorithm ${alg} is not allowed`);
  }
  const agentClaim = options.agentClaim ?? "sub";
  if (typeof agentClaim !== "string" || agentClaim.length === 0) throw new TypeError("agentClaim must be a claim name");
  if (agentClaim !== "sub") {
    (options.warn ?? consoleWarn)(
      `jwtTokens: agentClaim is ${JSON.stringify(agentClaim)}, not "sub". The agent id decides which policy edges apply, so this claim ` +
        "must be one the issuer sets and the user cannot change; a user-chosen claim lets a user pick their agent id (threat model F-04).",
    );
  }
  const revocations = revocationsOf(options);
  // With no fallback audience, a token is accepted only when its `aud`
  // names the board resource it was presented to.
  const restricted = options.audience === undefined;
  // Built once: a remote set caches keys across calls.
  const keys: JWTVerifyGetKey = options.jwks instanceof URL ? createRemoteJWKSet(options.jwks) : createLocalJWKSet(options.jwks);

  return tokenCheck(async (token, resource) => {
    if (typeof token !== "string" || token.length === 0) return undefined;
    // A resource must be a board resource, as for static tokens: the `aud`
    // it binds then names one board, which is what board-restricted means.
    if (resource !== undefined && resourceBoard(resource) === undefined) return undefined;
    // Never skip the audience check.
    const audience = resource === undefined ? options.audience : audiencesOf(resource);
    if (audience === undefined || (Array.isArray(audience) && audience.length === 0)) return undefined;
    const verify = {
      issuer: options.issuer,
      audience,
      algorithms: [...algorithms],
      requiredClaims: ["exp"],
      clockTolerance: options.clockTolerance,
    };
    let payload: JWTPayload | undefined;
    /** The key that verified it. */
    let signer: Parameters<typeof jwtVerify>[1] | undefined;
    try {
      ({ payload, key: signer } = await jwtVerify(token, keys, verify));
    } catch (e) {
      if (!(e instanceof errors.JOSEError)) throw e;
      if (e.code === errors.JWKSMultipleMatchingKeys.code) {
        // A token without `kid` against a set with several candidate keys:
        // try each, as jose documents. None verifying is a bad token.
        for await (const key of e as unknown as AsyncIterable<CryptoKey>) {
          try {
            ({ payload } = await jwtVerify(token, key, verify));
            signer = key;
            break;
          } catch (inner) {
            if (!(inner instanceof errors.JOSEError && TOKEN_ERRORS.has(inner.code))) throw inner;
          }
        }
        if (payload === undefined) return undefined;
      } else if (TOKEN_ERRORS.has(e.code)) {
        return undefined;
      } else {
        throw e;
      }
    }
    const agent = payload[agentClaim];
    if (!isAgentId(agent)) return undefined;
    const boards = resource === undefined ? audienceBoards(audience, payload.aud) : undefined;
    const answer: Verified = { agent, ...(typeof payload.exp === "number" && { expiresAt: payload.exp }), ...(boards && { boards }) };
    if (revocations === undefined) return answer;
    // Asked last: a bad token is refused also while the list is down, and only a good one can make a host fetch it.
    const jwt: RevocableJwt = { agent, jwt_sha256: await hashSigned(token), ...(typeof payload.iat === "number" && { iat: payload.iat }) };
    const said = revocations(jwt, answer);
    // Nothing waits between a live list's answer and this one: a list replaced meanwhile decides.
    if (!(said instanceof Promise)) return said;
    const left = await said;
    if (left === undefined) return undefined;
    // A function can take seconds, and the JWT may have expired meanwhile. With the same key, so nothing is fetched again.
    try {
      await jwtVerify(token, signer!, verify);
    } catch (e) {
      if (e instanceof errors.JOSEError && TOKEN_ERRORS.has(e.code)) return undefined;
      throw e;
    }
    return left;
  }, { restricted: () => restricted });
}

/**
 * What any check verified, in full, or undefined for a token to refuse: an
 * agent outside the grammar, or boards that leave out the one `resource`
 * names.
 */
async function ask(check: TokenCheck, token: string, resource: string | undefined): Promise<Verified | undefined> {
  const result = await check(token, resource);
  const verified = typeof result === "string" ? { agent: result } : result;
  if (!verified || !isAgentId(verified.agent)) return undefined;
  if (resource !== undefined && verified.boards) {
    const board = resourceBoard(resource);
    if (board === undefined || !verified.boards.includes(board)) return undefined;
  }
  return verified;
}

/** The validator result the Worker's resource server expects (OAuthResourceTokenValidation). */
export interface ResourceValidation {
  props: Record<string, never>;
  audience: string;
  userId: string;
  expiresAt?: number;
}

/**
 * A check as an OAuthResourceTokenValidator<Record<string, never>> for the
 * Worker host (`validateToken: () => resourceValidator(check)`). The agent
 * id is the `userId`, which the Worker's default identify reads. Null for a
 * refused token (401); a thrown error fails closed (503). Passes on the
 * `expiresAt` the check gave.
 */
export function resourceValidator(check: TokenCheck): (resource: string, token: string) => Promise<ResourceValidation | null> {
  return async (resource, token) => {
    const verified = await ask(check, token, resource);
    if (verified === undefined) return null;
    const result: ResourceValidation = { props: {}, audience: resource, userId: verified.agent };
    if (verified.expiresAt !== undefined) result.expiresAt = verified.expiresAt;
    return result;
  };
}

/**
 * A check as the `authenticate` option of the Bun host's handlers
 * (packages/core/src/{mcp,a2a,wake}.ts), which give it no resource. It
 * passes on what the check verified: the agent, the token's expiry, and the
 * boards the token was accepted for.
 *
 * Pass `resource`, a board resource, when the endpoint serves one board:
 * `https://{host}/boards/{board}`, or for an MCP endpoint that OAuth clients
 * find through its metadata that endpoint's own address, `/mcp` under it. The
 * token is checked against it, and the handler then refuses a call that
 * names any other board with `wrong_board`. Told another board (the A2A and
 * wake handlers know theirs), it refuses the token. Without `resource`, a
 * board-restricted static token is refused and a JWT needs a configured
 * `audience`. Throws on a `resource` that is not a board resource, since the
 * board to hold the token to would be unknown.
 */
export function authenticate(check: TokenCheck, resource?: string): (token: string, board?: string) => Promise<Verified | undefined> {
  const pinned = resource === undefined ? undefined : resourceBoard(resource);
  if (resource !== undefined && pinned === undefined) {
    throw new TypeError("authenticate: resource must be a board resource, https://{host}/boards/{board}, or /mcp under it");
  }
  return async (token, board) => {
    if (pinned !== undefined && board !== undefined && board !== pinned) return undefined;
    const verified = await ask(check, token, resource);
    if (verified === undefined) return undefined;
    return pinned === undefined ? verified : { ...verified, boards: [pinned] };
  };
}
