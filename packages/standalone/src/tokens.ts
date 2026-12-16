// Token check defaults (spec/v1.md section 14, section 7 step 1): a bearer
// token becomes an agent_id or is refused. Two sources, for solo use and for
// any OAuth issuer, and adapters for the Bun and Worker hosts. WebCrypto,
// fetch and jose only, so the same code runs in Bun and in Workers.
//
// Every check refuses a subject outside the agent_id grammar of section 2,
// `@board` included. A refusal resolves to undefined; an error the token is
// not to blame for (an unreachable JWKS) is thrown, so a host can fail
// closed with a server error rather than tell the client its token is bad.
// Tokens are never logged.

import { createLocalJWKSet, createRemoteJWKSet, errors, type JSONWebKeySet, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";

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

/**
 * The token check (section 14): the agent id for a bearer token, or
 * undefined to refuse. `resource` is the board resource the token was
 * presented to, when the host knows it. Rejects only for failures the token
 * is not to blame for.
 */
export type TokenCheck = (token: string, resource?: string) => Promise<string | undefined>;

/** What a check verified, for adapters that pass expiry on. */
interface Verified {
  agent: string;
  /** Absolute expiry, seconds since the Unix epoch. */
  expiresAt?: number;
}

type DetailedCheck = (token: string, resource?: string) => Promise<Verified | undefined>;

/** The detailed form behind each check built here, for resourceValidator. */
const DETAILED = new WeakMap<TokenCheck, DetailedCheck>();
/** Whether each check built here accepts a token only for the boards it names. */
const RESTRICTED = new WeakMap<TokenCheck, boolean>();

function tokenCheck(detailed: DetailedCheck, restricted: boolean): TokenCheck {
  const check: TokenCheck = async (token, resource) => (await detailed(token, resource))?.agent;
  DETAILED.set(check, detailed);
  RESTRICTED.set(check, restricted);
  return check;
}

/**
 * Whether a check accepts a token only for the boards it was issued for, so
 * a subject `*` policy row grants only that board's tokens (threat model
 * F-05). True for static tokens that all name `boards`, and for JWT checks
 * with no fallback `audience` (every token's `aud` must name the board).
 * Undefined for a check not built here.
 */
export function boardRestricted(check: TokenCheck): boolean | undefined {
  return RESTRICTED.get(check);
}

/** Where load-time warnings go. Default: console.warn. Never given a token. */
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
}

/**
 * A token check over a fixed list, for solo use. The list holds hashes only,
 * so the file it comes from is not a secret. A presented token is hashed and
 * compared with every entry in constant time. Throws on a malformed list:
 * an agent outside the grammar, a malformed or duplicate hash, or a bad
 * board id. A token restricted to `boards` is refused when the host gives no
 * resource.
 */
export function staticTokens(entries: StaticToken[]): TokenCheck {
  const table = entries.map((entry, i) => {
    if (!isAgentId(entry.agent)) throw new TypeError(`static token ${i}: agent is not an agent_id`);
    if (typeof entry.sha256 !== "string" || !SHA256_HEX.test(entry.sha256)) {
      throw new TypeError(`static token ${i}: sha256 must be 64 lowercase hex digits`);
    }
    let boards: Set<string> | undefined;
    if (entry.boards !== undefined) {
      if (!Array.isArray(entry.boards)) throw new TypeError(`static token ${i}: boards must be an array`);
      for (const board of entry.boards) {
        if (typeof board !== "string" || !BOARD_ID.test(board)) throw new TypeError(`static token ${i}: bad board id`);
      }
      boards = new Set(entry.boards);
    }
    return { agent: entry.agent, hash: unhex(entry.sha256), boards };
  });
  const seen = new Set<string>();
  for (const [i, entry] of entries.entries()) {
    if (seen.has(entry.sha256)) throw new TypeError(`static token ${i}: duplicate sha256`);
    seen.add(entry.sha256);
  }

  return tokenCheck(async (token, resource) => {
    if (typeof token !== "string" || token.length === 0) return undefined;
    const presented = await sha256(token);
    // Visit every entry and every byte: no early exit, no === on secrets.
    let found = -1;
    for (let i = 0; i < table.length; i++) {
      const hash = table[i]!.hash;
      let diff = 0;
      for (let j = 0; j < hash.length; j++) diff |= hash[j]! ^ presented[j]!;
      // Hashes are unique, so at most one entry matches.
      found = diff === 0 ? i : found;
    }
    if (found < 0) return undefined;
    const entry = table[found]!;
    if (entry.boards !== undefined) {
      // Fail closed: a board-restricted token needs to know the board.
      if (resource === undefined) return undefined;
      const board = resourceBoard(resource);
      if (board === undefined || !entry.boards.has(board)) return undefined;
    }
    return { agent: entry.agent };
  }, table.length > 0 && table.every((entry) => entry.boards !== undefined));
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
   * neither, every token is refused.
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
    return typeof payload.exp === "number" ? { agent, expiresAt: payload.exp } : { agent };
  }, restricted);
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
 * refused token (401); a thrown error fails closed (503). Passes `expiresAt`
 * on for checks built by jwtTokens.
 */
export function resourceValidator(check: TokenCheck): (resource: string, token: string) => Promise<ResourceValidation | null> {
  const detailed: DetailedCheck = DETAILED.get(check) ?? (async (token, resource) => {
    const agent = await check(token, resource);
    return agent === undefined ? undefined : { agent };
  });
  return async (resource, token) => {
    const verified = await detailed(token, resource);
    if (verified === undefined || !isAgentId(verified.agent)) return null;
    const result: ResourceValidation = { props: {}, audience: resource, userId: verified.agent };
    if (verified.expiresAt !== undefined) result.expiresAt = verified.expiresAt;
    return result;
  };
}

/**
 * A check as the `authenticate` option of the Bun MCP handler
 * (packages/core/src/mcp.ts), which knows no resource. Pass `resource` when
 * the endpoint serves one board, so board restrictions and RFC 8707
 * audiences can apply; without it a board-restricted static token is
 * refused and a JWT needs a configured `audience`.
 */
export function authenticate(check: TokenCheck, resource?: string): (token: string) => Promise<string | undefined> {
  return async (token) => {
    const agent = await check(token, resource);
    return isAgentId(agent) ? agent : undefined;
  };
}
