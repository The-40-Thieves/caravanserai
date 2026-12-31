// The outward A2A projection of a board (spec section 13, THE-1930): cards
// read as A2A tasks, and one Agent Card per board. It is read-only:
// GetTask and ListTasks over the A2A JSON-RPC binding. Every other A2A
// method, inbound messages included, is refused with UnsupportedOperationError.
//
// Shared by both hosts. Nothing here imports a runtime: the Bun host mounts
// `a2aHandler`, the Durable Object host's Worker calls `a2aCall` and
// `agentCardResponse` itself.
//
//   POST /boards/{board}/a2a                          JSON-RPC 2.0, token required
//   GET  /boards/{board}/.well-known/agent-card.json  the board's Agent Card, no token
//
// The A2A wire format is the released A2A 1.0 (protocolVersion "1.0"). Its
// TaskState values are the card states, spelled as A2A 1.0 JSON spells them
// (`working` is `TASK_STATE_WORKING`). `auth-required` and `unknown` are never
// produced. A card carries no message history and no artifacts, so tasks
// carry neither.

import { canonicalize, type Value } from "@caravanserai/jcs";
import { LOCAL_ORIGINS, originError, refusedOrigin } from "./origin";
import { badUrl, MAX_BODY_BYTES, readBody, type TokenResult, tooLarge, type Verified, verified } from "./request";

export type { TokenResult, TokenStanding, Verified } from "./request";

type Json = Record<string, unknown>;

/** The A2A protocol version these endpoints speak. */
export const A2A_VERSION = "1.0";
/** The Agent Card's path under a board's home (A2A section 8.2, relative to `/boards/{board}`). */
export const AGENT_CARD_PATH = "/.well-known/agent-card.json";
/** The JSON-RPC endpoint's path under a board's home. */
export const A2A_PATH = "/a2a";

/** Card states (spec section 6.1) and the A2A 1.0 TaskState each is. */
export const TASK_STATES = {
  submitted: "TASK_STATE_SUBMITTED",
  working: "TASK_STATE_WORKING",
  "input-required": "TASK_STATE_INPUT_REQUIRED",
  completed: "TASK_STATE_COMPLETED",
  failed: "TASK_STATE_FAILED",
  canceled: "TASK_STATE_CANCELED",
  rejected: "TASK_STATE_REJECTED",
} as const;

export type CardState = keyof typeof TASK_STATES;
export type TaskState = (typeof TASK_STATES)[CardState];

/**
 * A card as the board shows it to one agent (the core's `cards` read). The
 * last four members are present only for the card's parties: its owner,
 * reviewer and holder. An agent that sees the card only in its `ready` list
 * gets what `ready` shows.
 */
export interface CardRecord {
  id: string;
  state: string;
  generation: number;
  title: string;
  owner: string;
  /** Board seq of the card's latest message; `cards` lists the newest first. */
  updated?: number;
  lease_epoch?: number;
  reviewer?: string;
  holder?: string;
  awaiting?: string;
}

/** The caravanserai members of a task's metadata. */
export interface TaskMetadata {
  board: string;
  /** The card's generation: what a write sends back as `card.generation`. A2A 1.0 has no precondition field for it. */
  generation: number;
  title: string;
  owner: string;
  lease_epoch?: number;
  reviewer?: string;
  holder?: string;
  awaiting?: string;
}

/** An A2A 1.0 Task. Only the members a card can fill honestly. */
export interface Task {
  id: string;
  contextId: string;
  status: { state: TaskState };
  metadata: { caravanserai: TaskMetadata };
}

/**
 * Project one card onto an A2A Task. The board is the task's context. The
 * card's generation goes in metadata, so a client can send it back as the
 * precondition of a later write. Throws for a state that is not a card
 * state: the projection never invents one.
 */
export function toTask(board: string, card: CardRecord): Task {
  const state = Object.hasOwn(TASK_STATES, card.state) ? TASK_STATES[card.state as CardState] : undefined;
  if (state === undefined) {
    throw new Error(`card ${card.id} has state ${card.state}, which is not a card state`);
  }
  const meta: TaskMetadata = { board, generation: card.generation, title: card.title, owner: card.owner };
  if (card.lease_epoch !== undefined) meta.lease_epoch = card.lease_epoch;
  if (card.reviewer !== undefined) meta.reviewer = card.reviewer;
  if (card.holder !== undefined) meta.holder = card.holder;
  if (card.awaiting !== undefined) meta.awaiting = card.awaiting;
  return { id: card.id, contextId: board, status: { state }, metadata: { caravanserai: meta } };
}

// ---------- Agent Card ----------

/** An A2A 1.0 AgentCardSignature: a JWS in flattened parts. */
export interface AgentCardSignature {
  protected: string;
  signature: string;
}

export interface AgentCardOptions {
  /** Default: `caravanserai board {board}`. */
  name?: string;
  /** Default: a sentence saying what the endpoint serves. */
  description?: string;
  /** The deployment's provider, if it wants one published. */
  provider?: { organization: string; url: string };
}

/**
 * The Agent Card of one board. `url` is the board's JSON-RPC endpoint,
 * `https://{host}/boards/{board}/a2a`. Unsigned; see `signAgentCard`.
 */
export function agentCard(board: string, url: string, options: AgentCardOptions = {}): Json {
  const card: Json = {
    name: options.name ?? `caravanserai board ${board}`,
    description:
      options.description ??
      `The cards of caravanserai board ${board}, read as A2A tasks. Read-only: GetTask and ListTasks. ` +
        "A task's metadata.caravanserai.generation is the card's generation.",
    supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
    version: "1",
    capabilities: { streaming: false, pushNotifications: false },
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
    // A2A 1.0: schemes maps each scheme name to a StringList of scopes. No
    // scopes is an empty StringList, which proto3 JSON writes as {}.
    securityRequirements: [{ schemes: { bearer: {} } }],
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [
      {
        id: "cards",
        name: "Board cards",
        description: "Read the board's cards you may see as tasks: GetTask by card id, or ListTasks.",
        tags: ["caravanserai", "cards", "read-only"],
      },
    ],
  };
  if (options.provider) card.provider = { ...options.provider };
  return card;
}

/**
 * Signs Agent Cards. This is not the board key: the board key signs
 * receipts, home records and move exports only (spec section 8.3), so a deployment that
 * signs its cards gives them a key of their own.
 */
export interface CardSigner {
  /** The JWS `kid`: how a verifier finds the public key. */
  kid: string;
  /** Ed25519 signature (64 bytes) over `message`. */
  sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

const encoder = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromB64url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
  const bin = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** The JWS payload of a card (A2A section 8.4.1): the card without `signatures`, RFC 8785 canonical. */
function cardPayload(card: Json): string {
  const { signatures: _, ...rest } = card;
  return canonicalize(rest as Value);
}

/**
 * Sign an Agent Card as A2A section 8.4.2 says: a JWS with header
 * `{ alg: "EdDSA", typ: "JOSE", kid }` over the RFC 8785 canonical card
 * without `signatures`. Returns a copy with the signature in `signatures`.
 */
export async function signAgentCard(card: Json, signer: CardSigner): Promise<Json> {
  const header = b64url(encoder.encode(canonicalize({ alg: "EdDSA", kid: signer.kid, typ: "JOSE" })));
  const input = `${header}.${b64url(encoder.encode(cardPayload(card)))}`;
  const sig = await signer.sign(encoder.encode(input));
  if (!(sig instanceof Uint8Array) || sig.length !== 64) throw new Error("card signer must return a 64-byte Ed25519 signature");
  return { ...card, signatures: [{ protected: header, signature: b64url(sig) }] satisfies AgentCardSignature[] };
}

/**
 * Whether one of the card's signatures is an EdDSA JWS by `publicKey` (the
 * raw 32-byte Ed25519 key) over the card as it stands. A changed member, a
 * bad signature, or no signature at all gives false.
 */
export async function verifyAgentCard(card: Json, publicKey: Uint8Array): Promise<boolean> {
  const sigs = card.signatures;
  if (!Array.isArray(sigs)) return false;
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("raw", new Uint8Array(publicKey), { name: "Ed25519" }, false, ["verify"]);
  } catch {
    // Not a usable Ed25519 public key: nothing verifies.
    return false;
  }
  const payload = b64url(encoder.encode(cardPayload(card)));
  for (const s of sigs) {
    if (s === null || typeof s !== "object") continue;
    const { protected: header, signature } = s as Json;
    if (typeof header !== "string" || typeof signature !== "string") continue;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(fromB64url(header))) as Json;
      // The header signAgentCard writes: EdDSA, naming its key.
      if (parsed === null || typeof parsed !== "object" || parsed.alg !== "EdDSA") continue;
      if (typeof parsed.kid !== "string" || parsed.kid === "") continue;
      if (await crypto.subtle.verify({ name: "Ed25519" }, key, new Uint8Array(fromB64url(signature)), encoder.encode(`${header}.${payload}`))) {
        return true;
      }
    } catch {
      // A malformed signature verifies nothing.
    }
  }
  return false;
}

/** A card signer over a WebCrypto Ed25519 private key. */
export function cryptoKeySigner(kid: string, privateKey: CryptoKey): CardSigner {
  return {
    kid,
    sign: async (message) => new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, new Uint8Array(message))),
  };
}

/** The `moved` refusal (section 10), as the MCP endpoint answers it. */
export function movedResponse(board: string, home: string): Response {
  return Response.json({ error: "moved", message: `board ${board} has moved`, details: { home } }, { status: 409 });
}

/**
 * The Agent Card response for `GET` or `HEAD`; 405 for other methods.
 * `url` is the board's JSON-RPC endpoint.
 */
export async function agentCardResponse(
  req: Request,
  board: string,
  url: string,
  options: AgentCardOptions & { signer?: CardSigner } = {},
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return Response.json(
      { error: "method_not_allowed", message: `${req.method} is not allowed here` },
      { status: 405, headers: { Allow: "GET, HEAD" } },
    );
  }
  let card = agentCard(board, url, options);
  if (options.signer) card = await signAgentCard(card, options.signer);
  const headers = { "content-type": "application/json" };
  return new Response(req.method === "HEAD" ? null : JSON.stringify(card), { status: 200, headers });
}

// ---------- JSON-RPC ----------

/** Filters for the core's `cards` read. */
export interface CardQuery {
  card?: string;
  state?: CardState;
  /** The page cursor: the last card's `updated` and id. Give both or neither. */
  after_updated?: number;
  after?: string;
  limit?: number;
}

/** What the JSON-RPC endpoint needs from a host. BoardHost implements it. */
export interface TaskHost {
  /**
   * The core's `cards` read for one agent: `{ ok: { cards, total, more } }`
   * or a section 10 refusal. Throws (or returns `host_error`) when the host fails.
   */
  cards(board: string, agent: string, query: CardQuery): Promise<Json>;
}

/** JSON-RPC 2.0 and A2A error codes (A2A section 5.4 and 9.5). */
export const RPC = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  taskNotFound: -32001,
  unsupportedOperation: -32004,
  versionNotSupported: -32009,
} as const;

/** A2A methods this endpoint knows but does not serve: the hosts project cards outward only. */
const UNSUPPORTED = new Set([
  "SendMessage",
  "SendStreamingMessage",
  "CancelTask",
  "SubscribeToTask",
  "CreateTaskPushNotificationConfig",
  "GetTaskPushNotificationConfig",
  "ListTaskPushNotificationConfigs",
  "DeleteTaskPushNotificationConfig",
  "GetExtendedAgentCard",
]);

/** ListTasks page size bounds and default (A2A ListTasksRequest.page_size). */
const PAGE_DEFAULT = 50;
const PAGE_MAX = 100;

type Id = string | number | null;

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly reason?: string,
    readonly metadata?: Record<string, string>,
    /** More google.rpc details, after the ErrorInfo. */
    readonly details: Json[] = [],
    readonly domain = "a2a-protocol.org",
  ) {
    super(message);
  }
}

function rpcResponse(body: Json): Response {
  return Response.json({ jsonrpc: "2.0", ...body }, { status: 200 });
}

function errorBody(id: Id, e: RpcError): Json {
  const error: Json = { code: e.code, message: e.message };
  if (e.reason !== undefined) {
    error.data = [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: e.reason,
        domain: e.domain,
        ...(e.metadata && { metadata: e.metadata }),
      },
      ...e.details,
    ];
  }
  return { id, error };
}

const invalidParams = (field: string, message: string) => new RpcError(RPC.invalidParams, `${field}: ${message}`);

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}

/** Check the members both methods share: `tenant` and `historyLength`. */
function commonParams(params: Json): void {
  // This endpoint publishes no tenant, so only an empty one routes here.
  if (params.tenant !== undefined && params.tenant !== "") {
    if (typeof params.tenant !== "string") throw invalidParams("tenant", "must be a string");
    throw new RpcError(RPC.taskNotFound, "no such tenant on this endpoint", "TASK_NOT_FOUND");
  }
  // Cards keep no message history, so any history length returns none.
  if (params.historyLength !== undefined && params.historyLength !== null && !(isInt(params.historyLength) && params.historyLength >= 0)) {
    throw invalidParams("historyLength", "must be a non-negative integer");
  }
}

// A page token is the last card's (updated, id) pair: A2A 1.0 lists tasks
// most recently updated first, so the cursor carries that key and the id
// that breaks ties.
function encodeToken(updated: number, id: string): string {
  return b64url(encoder.encode(JSON.stringify([updated, id])));
}

function decodeToken(token: string): { updated: number; id: string } {
  try {
    const pair: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(fromB64url(token)));
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error("not a pair");
    const [updated, id] = pair as [unknown, unknown];
    if (!isInt(updated) || updated < 0 || typeof id !== "string" || id === "") throw new Error("bad pair");
    if (encodeToken(updated, id) !== token) throw new Error("not canonical");
    return { updated, id };
  } catch {
    throw invalidParams("pageToken", "is not a token this endpoint issued");
  }
}

/** The host's answer as cards, or the JSON-RPC error it maps to. */
function cardsOf(res: Json): { cards: CardRecord[]; total: number; more: boolean } {
  const ok = res.ok as { cards?: unknown; total?: unknown; more?: unknown } | undefined;
  if (ok && Array.isArray(ok.cards) && typeof ok.total === "number") {
    return { cards: ok.cards as CardRecord[], total: ok.total, more: ok.more === true };
  }
  if (res.error === "moved") throw new Moved((res.details as { home?: string } | undefined)?.home ?? "");
  if (res.error === "wrong_board") throw new NotHosted();
  if (res.error === "rate_limited") throw rateLimitError(res.details as { retry_after_ms?: number; limit?: string } | undefined);
  if (res.error === "bad_request") throw new RpcError(RPC.invalidParams, String(res.message ?? "invalid parameters"));
  throw new HostError(typeof res.host_error === "string" ? res.host_error : `unexpected board response: ${JSON.stringify(res)}`);
}

/**
 * A refused read as A2A reports one: section 3.3.2 files "rate limit
 * exceeded" under system errors, -32603 in JSON-RPC, with the wait as a
 * google.rpc.RetryInfo.
 */
function rateLimitError(details: { retry_after_ms?: number; limit?: string } = {}): RpcError {
  const wait = details.retry_after_ms ?? 1_000;
  const metadata = { retryAfterMs: String(wait), ...(details.limit !== undefined && { limit: details.limit }) };
  const retry = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: `${wait / 1000}s` };
  return new RpcError(RPC.internal, "rate limit exceeded; retry later", "RATE_LIMITED", metadata, [retry], "caravanserai");
}

class Moved extends Error {
  constructor(readonly home: string) {
    super("moved");
  }
}

class HostError extends Error {}

class NotHosted extends Error {}

function notHosted(board: string): Response {
  return Response.json({ error: "wrong_board", message: `board ${board} is not hosted here` }, { status: 404 });
}

async function getTask(host: TaskHost, board: string, agent: string, params: Json): Promise<Task> {
  commonParams(params);
  if (typeof params.id !== "string" || params.id === "") throw invalidParams("id", "is required");
  const { cards } = cardsOf(await host.cards(board, agent, { card: params.id, limit: 1 }));
  const card = cards[0];
  // A card the agent may not see is answered exactly like one that does not
  // exist (A2A section 7: never reveal what the caller cannot access).
  if (!card) throw new RpcError(RPC.taskNotFound, "task not found", "TASK_NOT_FOUND", { taskId: params.id });
  return toTask(board, card);
}

async function listTasks(host: TaskHost, board: string, agent: string, params: Json): Promise<Json> {
  commonParams(params);
  for (const name of ["contextId", "status", "pageToken"] as const) {
    if (params[name] !== undefined && typeof params[name] !== "string") throw invalidParams(name, "must be a string");
  }
  if (params.includeArtifacts !== undefined && typeof params.includeArtifacts !== "boolean") {
    throw invalidParams("includeArtifacts", "must be a boolean");
  }
  if (params.statusTimestampAfter !== undefined) {
    // A card keeps no time of its last change, so this filter cannot be honored.
    throw new RpcError(RPC.unsupportedOperation, "statusTimestampAfter is not supported: cards keep no status timestamps", "UNSUPPORTED_OPERATION");
  }
  let pageSize = PAGE_DEFAULT;
  if (params.pageSize !== undefined && params.pageSize !== null) {
    if (!(isInt(params.pageSize) && params.pageSize >= 1 && params.pageSize <= PAGE_MAX)) {
      throw invalidParams("pageSize", `must be an integer from 1 to ${PAGE_MAX}`);
    }
    pageSize = params.pageSize;
  }
  const after = params.pageToken ? decodeToken(params.pageToken as string) : undefined;

  const empty = { tasks: [], nextPageToken: "", pageSize, totalSize: 0 };
  // Every task's context is its board.
  // Any given contextId other than the board, the empty string included, matches nothing.
  if (params.contextId !== undefined && params.contextId !== board) return empty;
  let state: CardState | undefined;
  const status = params.status as string | undefined;
  if (status && status !== "TASK_STATE_UNSPECIFIED") {
    // No card is ever auth-required.
    if (status === "TASK_STATE_AUTH_REQUIRED") return empty;
    state = (Object.keys(TASK_STATES) as CardState[]).find((s) => TASK_STATES[s] === status);
    if (state === undefined) throw invalidParams("status", `${status} is not a TaskState`);
  }

  const query: CardQuery = { limit: pageSize };
  if (state !== undefined) query.state = state;
  if (after !== undefined) {
    query.after_updated = after.updated;
    query.after = after.id;
  }
  const page = cardsOf(await host.cards(board, agent, query));
  const last = page.cards[page.cards.length - 1];
  return {
    tasks: page.cards.map((c) => toTask(board, c)),
    nextPageToken: page.more && last ? encodeToken(last.updated ?? 0, last.id) : "",
    pageSize,
    totalSize: page.total,
  };
}

export interface A2aCallOptions {
  /** Called when the host fails; the client gets an internal error with a fixed message. Default: console.error. */
  onError?: (error: unknown) => void;
}

/**
 * Serve one JSON-RPC request to a board's A2A endpoint for an authenticated
 * agent. The caller has already refused a moved board and checked the
 * token. JSON-RPC errors are HTTP 200; only a board that moves while the
 * call runs is answered with HTTP 409 `moved`, as the MCP endpoint does,
 * and a board the host does not have with HTTP 404 `wrong_board`. A body
 * over MAX_BODY_BYTES is HTTP 413.
 */
export async function a2aCall(
  host: TaskHost,
  board: string,
  agent: string,
  req: Request,
  options: A2aCallOptions = {},
): Promise<Response> {
  if (req.method !== "POST") {
    return Response.json(
      { error: "method_not_allowed", message: `${req.method} is not allowed here` },
      { status: 405, headers: { Allow: "POST" } },
    );
  }
  let body: unknown;
  try {
    const text = await readBody(req, MAX_BODY_BYTES);
    if (text === undefined) return tooLarge(MAX_BODY_BYTES);
    body = JSON.parse(text);
  } catch {
    return rpcResponse(errorBody(null, new RpcError(RPC.parse, "invalid JSON payload")));
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    // A2A methods each answer one request; batches are not served.
    return rpcResponse(errorBody(null, new RpcError(RPC.invalidRequest, "expected one JSON-RPC request object")));
  }
  const msg = body as Json;
  const id = msg.id;
  if (typeof id !== "string" && !isInt(id)) {
    // Every A2A method has a result, so a notification (no id) is refused too.
    return rpcResponse(errorBody(null, new RpcError(RPC.invalidRequest, "a request needs a string or integer id")));
  }
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcResponse(errorBody(id, new RpcError(RPC.invalidRequest, "not a JSON-RPC 2.0 request")));
  }
  // A2A section 3.6: a request without A2A-Version is version 0.3, which
  // has other wire forms. Only 1.0 is served.
  const version = req.headers.get("a2a-version")?.trim();
  if (version !== A2A_VERSION) {
    return rpcResponse(
      errorBody(
        id,
        new RpcError(RPC.versionNotSupported, `A2A version ${version || "0.3"} is not supported; send A2A-Version: ${A2A_VERSION}`, "VERSION_NOT_SUPPORTED", {
          supported: A2A_VERSION,
        }),
      ),
    );
  }
  // Params are checked only for the methods served, so an unknown or
  // unsupported method is named as such whatever its params.
  const params = (): Json => {
    const p = msg.params === undefined ? {} : msg.params;
    if (p === null || typeof p !== "object" || Array.isArray(p)) throw invalidParams("params", "must be an object");
    return p as Json;
  };
  try {
    switch (msg.method) {
      case "GetTask":
        return rpcResponse({ id, result: await getTask(host, board, agent, params()) });
      case "ListTasks":
        return rpcResponse({ id, result: await listTasks(host, board, agent, params()) });
      default:
        if (UNSUPPORTED.has(msg.method)) {
          throw new RpcError(
            RPC.unsupportedOperation,
            `${msg.method} is not supported: this board projects its cards outward only, read-only`,
            "UNSUPPORTED_OPERATION",
          );
        }
        throw new RpcError(RPC.methodNotFound, `method ${msg.method} not found`);
    }
  } catch (e) {
    if (e instanceof RpcError) return rpcResponse(errorBody(id, e));
    if (e instanceof Moved) return movedResponse(board, e.home);
    if (e instanceof NotHosted) return notHosted(board);
    // A host failure, or a card the projection refused: not the client's
    // fault. Its text can carry internals, so it goes to onError only.
    try {
      (options.onError ?? ((err) => console.error("A2A call failed", err)))(e);
    } catch {
      // A broken reporter must not turn the error into a failed request.
    }
    return rpcResponse(errorBody(id, new RpcError(RPC.internal, "internal error")));
  }
}

// ---------- the Bun host's handler ----------

/** What the Bun handler needs from a host. BoardHost implements it. */
export interface A2aHost extends TaskHost {
  /** The new home's locator if the board has moved away. */
  moved(board: string): string | undefined;
  /** Whether the host has the board in any state. */
  has(board: string): boolean;
}

export interface A2aOptions {
  host: A2aHost;
  /**
   * The token check (section 14): the agent id for a bearer token, or what
   * the check verified, or undefined to refuse; throw when the check itself
   * fails (503). The check the MCP endpoint uses fits; this one is also told
   * the board.
   */
  authenticate: (token: string, board: string) => TokenResult | Promise<TokenResult>;
  /**
   * The board's home locator, `https://{host}/boards/{board}` (section
   * 12.2): its Agent Card names `{locator}/a2a` as the endpoint. Pass the
   * BoardHost's `locator` option. Default: the request's origin, which the
   * caller's Host header sets, so `cardSigner` needs this option.
   */
  locator?: (board: string) => string;
  /** Signs each board's Agent Card, naming the board's `locator`. Default: cards are unsigned. */
  cardSigner?: (board: string) => CardSigner | undefined;
  /** Agent Card name, description and provider for a board. */
  card?: (board: string) => AgentCardOptions;
  /**
   * Hostnames of the browser Origins this endpoint accepts, as the option of
   * the same name in McpOptions: a list replaces the default (localhost,
   * 127.0.0.1 and [::1]), and a request without an Origin always passes. The
   * Agent Card is public: every Origin may read it.
   */
  allowedOriginHostnames?: readonly string[];
  /** Called when the token check throws or the host fails. Default: console.error. */
  onError?: (error: unknown, during: "token check" | "call" | "card") => void;
}

// Anchored at both ends: a home locator has no path before /boards/ (section 12.1).
const PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})(\/a2a|\/\.well-known\/agent-card\.json)$/;

function unauthenticated(message: string): Response {
  return Response.json(
    { error: "unauthenticated", message },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="caravanserai"' } },
  );
}

/**
 * A fetch handler for a board's A2A endpoint and Agent Card. Resolves to
 * undefined for any other path, so it composes: `(await a2a(req)) ?? mcp(req)`.
 * A request whose URL does not parse gets 400.
 *
 * Order, as the MCP endpoint: the JSON-RPC endpoint refuses an Origin that is
 * not allowed with 403; a moved board is answered with 409 `moved`; a board
 * this host does not have gets 404 `wrong_board`; then the Agent Card is
 * served without a token, and the JSON-RPC endpoint checks it (401, or 503
 * when the check fails without deciding). Throws, before it serves anything,
 * on a `cardSigner` without a `locator`.
 */
export function a2aHandler(options: A2aOptions): (req: Request) => Promise<Response | undefined> {
  const { host } = options;
  if (options.cardSigner && !options.locator) {
    throw new Error("cardSigner needs the locator option: a signed Agent Card must not name an address taken from the request");
  }
  const origins = [...(options.allowedOriginHostnames ?? LOCAL_ORIGINS)];
  const report = (e: unknown, during: "token check" | "call" | "card") => {
    try {
      (options.onError ?? ((err, what) => console.error(`A2A ${what} failed`, err)))(e, during);
    } catch {
      // A broken reporter must not turn the answer into a failed request.
    }
  };
  return async (req) => {
    const url = URL.parse(req.url);
    if (!url) return badUrl();
    const m = PATH.exec(url.pathname);
    if (!m) return undefined;
    const board = m[1]!;
    const refused = m[2] === A2A_PATH ? refusedOrigin(req, origins) : undefined;
    if (refused !== undefined) return originError(refused);
    const moved = host.moved(board);
    if (moved !== undefined) return movedResponse(board, moved);
    if (!host.has(board)) return notHosted(board);
    if (m[2] === AGENT_CARD_PATH) {
      try {
        const signer = options.cardSigner?.(board);
        const home = options.locator?.(board) ?? `${url.origin}/boards/${board}`;
        return await agentCardResponse(req, board, `${home.replace(/\/$/, "")}${A2A_PATH}`, {
          ...options.card?.(board),
          ...(signer && { signer }),
        });
      } catch (e) {
        report(e, "card");
        return Response.json({ error: "unavailable", message: "agent card unavailable" }, { status: 503 });
      }
    }

    const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(req.headers.get("authorization") ?? "");
    if (!match) return unauthenticated("a bearer token is required");
    let who: Verified | undefined;
    try {
      who = verified(await options.authenticate(match[1]!, board), board);
    } catch (e) {
      // A check that failed says nothing about the token: 503, not 401.
      report(e, "token check");
      return Response.json({ error: "unavailable", message: "token check failed" }, { status: 503 });
    }
    if (who === undefined) return unauthenticated("token refused");
    return a2aCall(host, board, who.agent, req, { onError: (e) => report(e, "call") });
  };
}
