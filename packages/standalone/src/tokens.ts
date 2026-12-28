// Token check defaults (spec/v1.md section 14, section 7 step 1): a bearer
// token becomes an agent_id or is refused. Two sources, for solo use and for
// any OAuth issuer, and adapters for the Bun and Worker hosts. WebCrypto,
// fetch, jose and our own JSON parser only, so the same code runs in Bun and
// in Workers.
//
// Every check refuses a subject outside the agent_id grammar of section 2,
// `@board` included. A refusal resolves to undefined; an error the token is
// not to blame for (an unreachable JWKS) is thrown, so a host can fail
// closed with a server error rather than tell the client its token is bad.
// Tokens are never logged, and an error about a token list quotes nothing
// from it: someone may have pasted a token where its hash belongs.

import { parse, PlainJsonError, type Reason } from "@caravanserai/jcs";
import { createLocalJWKSet, createRemoteJWKSet, errors, type JSONWebKeySet, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";
import { type Restriction, RESTRICTIONS } from "./restriction";

/** The spec's agent_id grammar (section 2). `@board` and other board names never match. */
const AGENT_ID = /^[A-Za-z0-9._:/+-][A-Za-z0-9._:@/+-]{0,255}$/;
/** A board id: a 26-char Crockford ULID, as in the Worker's BOARD_PATH. */
const BOARD_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** The path of a board resource, `https://{host}/boards/{board}`. */
const RESOURCE_PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** True for a string in the agent_id grammar. False for `@board`. */
export function isAgentId(value: unknown): value is string {
  return typeof value === "string" && AGENT_ID.test(value);
}

/** What a token check verified. */
export interface Verified {
  /** The agent id the token speaks for. */
  agent: string;
  /** Absolute expiry, seconds since the Unix epoch. A wake stream closes then. */
  expiresAt?: number;
  /** The only boards the token was accepted for. Absent: every board. */
  boards?: readonly string[];
  /** From a check whose list can be replaced (liveTokens): whether the token is still good. */
  standing?: TokenStanding;
}

/**
 * What a check says of a token after it accepted it, so that the Bun host
 * can close a wake stream whose token was revoked. It holds the token's
 * hash, never the token.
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
 * Undefined for a check not built here.
 */
export function boardRestricted(check: TokenCheck): boolean | undefined {
  return RESTRICTIONS.get(check)?.restricted();
}

/** Where warnings go. Default: console.warn. Never given a token. */
export type Warn = (message: string) => void;

const consoleWarn: Warn = (message) => console.warn(message);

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
 * The boards a token without a resource was accepted for: those named by
 * the configured audiences its `aud` holds. Undefined, for no restriction,
 * when one of those audiences is not a board resource.
 */
function audienceBoards(configured: string | string[], aud: unknown): string[] | undefined {
  const matched = [configured].flat().filter((a) => [aud].flat().includes(a)).map(resourceBoard);
  return matched.some((board) => board === undefined) ? undefined : (matched as string[]);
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
 * below them, and would read as long expired; one in microseconds is above,
 * and would read as never.
 */
const EXPIRES_MIN = 1_000_000_000_000;
const EXPIRES_MAX = 253_402_300_799_999;

function tokenEntry(value: unknown, i: number): StaticToken {
  const refuse = (reason: string) => new TypeError(`static token ${i}: ${reason}`);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw refuse("must be an object");
  // Plain objects only: another prototype can hold members that are not the entry's own.
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw refuse("must be an object");
  // An ignored member could be a misspelt `boards`, and the token then good for every board.
  if (!Reflect.ownKeys(value).every((k) => ENTRY_MEMBERS.has(k))) {
    throw refuse("unknown member; an entry has only agent, sha256, boards and expires_at");
  }
  // Read each member once: what is checked is what is returned.
  const { agent, sha256, boards, expires_at } = value as Record<string, unknown>;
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
    if (typeof expires_at !== "number" || !Number.isInteger(expires_at) || expires_at < EXPIRES_MIN || expires_at > EXPIRES_MAX) {
      throw refuse("expires_at must be whole milliseconds since the Unix epoch");
    }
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

/**
 * Parse the text of a token list file, then parseTokens. The parser refuses
 * duplicate member names, where JSON.parse would silently keep the last one,
 * the last of two `boards` say. Text that does not parse throws a
 * SyntaxError with the reason and the line. Unlike JSON.parse's, its message
 * quotes nothing from the text.
 */
export function loadTokens(text: string): StaticToken[] {
  let value: unknown;
  try {
    value = parse(text);
  } catch (e) {
    if (!(e instanceof PlainJsonError)) throw e;
    const line = e.offset === undefined ? "" : `, line ${text.slice(0, e.offset).split(/\r\n|\r|\n/).length}`;
    throw new SyntaxError(`static token list: ${parseFailure(e.reason)}${line}`);
  }
  return parseTokens(value);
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
 * A token check over a fixed list, for solo use. The list holds hashes only,
 * so the file it comes from is not a secret. A presented token is hashed and
 * compared with every entry in constant time. Throws on a malformed list, as
 * parseTokens does, and works on a copy. Read a list from a file with
 * loadTokens. A token restricted to `boards` is refused when the host gives
 * no resource, and one with `expires_at` from that moment on. For a list
 * that can change while the host runs, see liveTokens.
 */
export function staticTokens(entries: StaticToken[]): TokenCheck {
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
   * closed with 4401. An empty list refuses everyone. A call whose token was
   * accepted before may still finish.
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
  const listeners = new Set<() => void>();
  const warn = (message: string) => {
    try {
      (options.warn ?? consoleWarn)(message);
    } catch {
      // The list is in force: a broken sink must not make it look refused.
    }
  };

  /** The standing of the token of `row`, which the check accepted at `resource` with `expiresAt`. */
  const standing = ({ agent, sha256 }: Row, resource: string | undefined, expiresAt: number | undefined): TokenStanding => ({
    ...(expiresAt !== undefined && { expiresAt }),
    current() {
      const row = table.byHash.get(sha256);
      return row?.agent === agent ? accept(row, resource) : undefined;
    },
    onChange(listener) {
      // Its own entry, so one function may listen twice.
      const entry = () => listener();
      listeners.add(entry);
      return () => void listeners.delete(entry);
    },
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
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // Its error is not quoted: what it holds is unknown here.
          warn("liveTokens: a listener given to a token's onChange threw, so what it guards may still be open. The new list is in force.");
        }
      }
      if (hasUnbound(table) && !hasUnbound(before) && [...wildcards].some((inForce) => inForce())) {
        warn(
          "liveTokens: the new list has tokens without `boards`, and a policy built with this check has rows with subject \"*\", which now grant those tokens on every board. " +
            'Use "*" only with static tokens that all name `boards` (threat model F-05).',
        );
      }
    },
  };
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
   * token's `aud` must include the resource instead (RFC 8707). With
   * neither, every token is refused. A token accepted for a fallback
   * audience that is a board resource acts on that board only.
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
  /** Leeway for `exp` and `nbf`, in seconds or a jose duration string. */
  clockTolerance?: number | string;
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

/**
 * A token check for any OAuth issuer that issues JWT access tokens. Verifies
 * signature, `iss`, `exp` (required) and `aud`, then reads the agent id from
 * `agentClaim`. Resolves undefined for an invalid token; rejects when the
 * JWKS cannot be fetched or is not a key set, so the Worker answers 503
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
    const audience = resource ?? options.audience;
    if (audience === undefined || (Array.isArray(audience) && audience.length === 0)) return undefined;
    const verify = {
      issuer: options.issuer,
      audience,
      algorithms: [...algorithms],
      requiredClaims: ["exp"],
      clockTolerance: options.clockTolerance,
    };
    let payload: JWTPayload | undefined;
    try {
      ({ payload } = await jwtVerify(token, keys, verify));
    } catch (e) {
      if (!(e instanceof errors.JOSEError)) throw e;
      if (e.code === errors.JWKSMultipleMatchingKeys.code) {
        // A token without `kid` against a set with several candidate keys:
        // try each, as jose documents. None verifying is a bad token.
        for await (const key of e as unknown as AsyncIterable<CryptoKey>) {
          try {
            ({ payload } = await jwtVerify(token, key, verify));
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
    return { agent, ...(typeof payload.exp === "number" && { expiresAt: payload.exp }), ...(boards && { boards }) };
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
 * Pass `resource`, a board resource, when the endpoint serves one board: the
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
    throw new TypeError("authenticate: resource must be a board resource, https://{host}/boards/{board}");
  }
  return async (token, board) => {
    if (pinned !== undefined && board !== undefined && board !== pinned) return undefined;
    const verified = await ask(check, token, resource);
    if (verified === undefined) return undefined;
    return pinned === undefined ? verified : { ...verified, boards: [pinned] };
  };
}
