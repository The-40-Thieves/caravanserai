// A test deployment of the Durable Object host: a static token table in
// place of a real authorization server, JWTs signed with a test key (jwt.ts),
// and a fixture-only route that creates boards, plus the conformance hooks
// (policy knobs and a store dump), and a second board class whose receipts a
// host signer signs. Run by worker.test.ts and conformance.test.ts under
// local workerd.
//
// It serves two homes of the same kind, for moving boards (section 12.4):
// home A at the root, with its public origin `https://a.home.test`, and
// home B under `/b`, at `https://b.home.test`. Each has its own board
// class and namespace, since a board object is named by its board id.
// The boards a host signer signs for are a third home under `/s`, at
// `https://s.home.test`, for the move and import routes.
// Under `/c` home A's boards are served again by a Worker with no origin
// configured, as in a first local run. A test sets the hostname a request
// arrives on with the header `x-test-host` (then over https).
// Under `/l` and `/h` are two homes, at `https://l.home.test` and
// `https://h.home.test`, whose token list and policies are in the KV namespace
// CONFIG and change while they run: key `tokens`, and `policy:{board}` for
// each board. The value `!throw` makes a read of it throw, `!busy` makes it
// throw an OAuthError with status 429, `!hang` makes it never end, and a value
// after `!slow ` comes half a second late. Their wake
// streams end after 3 seconds, and 25 under `/h`, which is long enough for the
// object to hibernate first. Their `onError` always throws, once it has kept
// what it heard. Their token check throws for `tok-unlisted` unless it is asked
// about the address of an MCP endpoint, as an issuer does that knows only that one,
// and refuses `tok-foreign` and `tok-limited` there with an error of its own.
// For an MCP endpoint, it answers `tok-limited` with a 429.
// Test-only routes, per home (prefixed with `/b` for home B):
//
//   POST /test/boards                 create a board, with the id of `?id=` if given;
//                                     a failure is 500 { error }
//   POST /test/boards/{id}/knobs      set its policy knobs
//   POST /test/boards/{id}/limits     turn on admission limits: a partial Limits in
//                                     (every limit not named is off)
//   GET  /test/boards/{id}/dump       its receipts and envelopes (404: no store)
//   POST /test/boards/{id}/prepare    the key to seal its seed to: { key } out
//   POST /test/boards/{id}/move       move it: { locator, to? } in, the move out
//                                     (repeated for the same locator: the export again)
//   POST /test/boards/{id}/import     { export, locator, sealedSeed? } in
//   POST /test/boards/{id}/release    delete a moved board's seed
//   GET  /test/boards/{id}/schema     its stored schema version (THE-1935)
//   POST /test/boards/{id}/newer      create it on a store a newer build stamped:
//                                     { version } in, the error and what is stored out
//   GET  /test/boards/{id}/storage    its object's table names, and the instance
//                                     (new after hibernation)
//   GET  /test/boards/{id}/sockets    the attachments of its open sockets
//   POST /test/boards/{id}/reset      stop its object as a forced update does
//   POST /test/boards/{id}/pad        { bytes } of filler in its export (0: none)
//   GET  /test/defaults               one board whose policy sets no admission, and
//                                     one with admission turned off: how many of 60
//                                     reads at once each refused
//   POST /test/nopolicy               create a board whose policy function gives nothing: { error }
//   GET  /test/spans                  the spans this isolate recorded (THE-1935)
//   POST /test/options                { wakeStreamMs?, maxAgeMs? } in, what boardObject
//                                     throws for them out: { error }
//
// Under `/l` and `/h` only:
//
//   POST /test/config                 { key, value } into CONFIG (null: delete it)
//   GET  /test/errors                 what `onError` of the Worker heard
//   GET  /test/reads                  how often a token check read the token list
//   GET  /test/checks                 what the last two token checks got as their request:
//                                     { url, method, headers, cf } each
//   GET  /test/boards/{id}/errors     what `onError` of the board heard, and how often
//                                     its policy was read: { errors, reads }
//   POST /test/boards/{id}/row        { name, value } into the object's own table, _cv_host
//                                     (null: delete it), behind the object's back
//   POST /test/boards/{id}/full       { full }: whether that table takes no policy
//   GET  /test/boards/{id}/policy     the policy document in that table, as JSON
//
// Home B signs its boards' A2A Agent Cards with CARD_KEY, a test-only key
// that is no board's key (spec section 8.3); home A serves them unsigned.
// Home B also gives each board a server name of its own, and home S has a
// `name` function that throws; home A sets no name. Home S has a list of the
// browser Origins it takes, and the others have the default.
//
// An operator call the board object refuses answers 409
// `{ refused: <refusal>, during }`; any other failure is thrown.

import { createPrivateKey, sign } from "node:crypto";
import { OAuthError } from "@cloudflare/workers-oauth-provider";
import { type Span, type SpanOptions, trace, type Tracer } from "@opentelemetry/api";
import wasm from "../../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm";
import { boardTokenOf, type Knobs, THROWING_TOKEN, TOKENS, testPolicy } from "@caravanserai/conformance/policy";
import { Admission, type HostLimits, type Limits } from "@caravanserai/core/admission";
import { boardObject, boardWorker, createBoard, parseRefusal, type BoardRpc, type ServerNameOption } from "../../src";
import { loadTokens, resourceValidator, staticTokens, storedPolicy } from "../../../standalone/src";
import { checkJwt } from "./jwt";
import { hostSigner } from "./signer";

type Namespace = DurableObjectNamespace<BoardRpc & Rpc.DurableObjectBranded>;

interface Env {
  BOARDS: Namespace;
  BOARDS_B: Namespace;
  SIGNED: Namespace;
  UNLIMITED: Namespace;
  LIVE: Namespace;
  SLEEPY: Namespace;
  CONFIG: KVNamespace;
}

/**
 * A test-only OpenTelemetry tracer provider, registered globally the way a
 * deployment registers its own: it proves @opentelemetry/api runs in
 * workerd and lets the tests read the spans the hosts make.
 */
const SPANS: { name: string; kind?: number; attributes: Record<string, unknown>; status?: unknown }[] = [];
const recordingTracer = {
  startSpan(name: string, options: SpanOptions = {}): Span {
    const r = { name, kind: options.kind, attributes: { ...options.attributes } as Record<string, unknown>, status: undefined as unknown };
    if (SPANS.length < 1_000) SPANS.push(r);
    const span: Span = {
      spanContext: () => ({ traceId: "0".repeat(31) + "1", spanId: "0".repeat(15) + "1", traceFlags: 1 }),
      setAttribute: (k, v) => ((r.attributes[k] = v), span),
      setAttributes: (a) => (Object.assign(r.attributes, a), span),
      addEvent: () => span,
      addLink: () => span,
      addLinks: () => span,
      setStatus: (st) => ((r.status = st), span),
      updateName: () => span,
      end: () => undefined,
      isRecording: () => true,
      recordException: () => undefined,
    };
    return span;
  },
} as unknown as Tracer;
trace.setGlobalTracerProvider({ getTracer: () => recordingTracer });

/** A fixed, test-only Agent Card key for home B. Its public half: `x`. */
export const CARD_KEY = {
  kty: "OKP",
  crv: "Ed25519",
  x: "sqQU0o9F6wmkc01SiHf6oHCKK2761vzQdH9IKsmUWwE",
  d: "Us2cX79y4qubzlKAHDtG735rpOfWw-CSemtvnVC7fW4",
};
const cardKey = createPrivateKey({ key: CARD_KEY, format: "jwk" });

/** The suite's policy without its `admission`: what limits it gets is the host's choice. */
const noAdmission = () => ({ ...testPolicy(() => undefined), admission: undefined });

/** Boards whose receipts the host signs (spec section 14, receipt signer). */
export const SignedBoard = boardObject<Env>({ wasm, policy: noAdmission, signer: hostSigner });

const NO_POLICY_BOARD = "01J00000000000000000000000";

/** The same policy, with the host's own limits turned off. */
export const UnlimitedBoard = boardObject<Env>({
  wasm,
  // For this board the function gives nothing, against its type.
  policy: (board) => (board === NO_POLICY_BOARD ? (undefined as never) : noAdmission()),
  admission: false,
});

/** Every limit that can be off. */
const OFF: Partial<Limits> = {
  writesPerSender: null,
  writesPerBoard: null,
  heartbeatDivisor: null,
  createsPerHour: null,
  waitingDeliveries: null,
  storedBytes: null,
  storedBytesPerSender: null,
  leaseMsMax: null,
  cascades: null,
  readsPerAgent: null,
  wakeConnections: null,
  heldCalls: null,
};

/** An object's table names. Local workerd keeps the object's name in a table of its own. */
const tableNames = (sql: SqlStorage) =>
  [...sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")].map((r) => r.name).filter((n) => !n.startsWith("__miniflare"));

/** The attachments of an object's open sockets. */
const attachments = (ctx: DurableObjectState): unknown[] => ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN).map((ws) => ws.deserializeAttachment());

/**
 * A home's board class, with test-only hooks: policy knobs and a store
 * dump. Each home keeps its own knobs, set only through the board object's
 * own `knobs` method, so the map read by a board's policy is the one in
 * that object's isolate.
 */
function testBoard() {
  const knobs = new Map<string, Knobs>();
  // Admission limits per board, set at run time: the policy reaches them
  // through `admission`, which looks the board's up on every call.
  const limits = new Map<string, Admission>();
  const Base = boardObject<Env>({
    wasm,
    policy: (board) => {
      const base = testPolicy(() => knobs.get(board));
      const admission: HostLimits = {
        read: (b, agent) => limits.get(board)?.read(b, agent),
        wake: (open) => limits.get(board)?.wake(open),
        hold: (held) => limits.get(board)?.hold(held) ?? true,
        pacer: (b) => {
          const p = () => limits.get(board)?.pacer(b);
          return {
            get batch() {
              return p()?.batch ?? 64;
            },
            wait: () => p()?.wait() ?? base.admission.pacer(b).wait(),
            took: () => p()?.took(),
          };
        },
        finish: (committed) => limits.get(board)?.finish(committed),
      };
      return { ...base, admit: (r) => limits.get(board)?.admit(r) ?? base.admit(r), admission };
    },
  });
  return class extends Base {
    readonly #instance = crypto.randomUUID();

    async storage(): Promise<{ tables: string[]; instance: string }> {
      return { tables: tableNames(this.ctx.storage.sql), instance: this.#instance };
    }

    async sockets(): Promise<unknown[]> {
      return attachments(this.ctx);
    }

    async reset(): Promise<void> {
      this.ctx.abort("test reset");
    }

    /** Filler that only an export reads: cursors of agents that do not exist. */
    async pad(bytes: number): Promise<void> {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM cursors WHERE agent LIKE 'pad-%'");
      const row = 1_000_000;
      for (let i = 0; i * row < bytes; i++) {
        sql.exec("INSERT INTO cursors (agent, cursor) VALUES (?, 1)", `pad-${i}-`.padEnd(Math.min(row, bytes - i * row), "x"));
      }
    }

    async knobs(board: string, k: Knobs): Promise<void> {
      knobs.set(board, k);
    }

    async limits(board: string, l: Partial<Limits>): Promise<void> {
      const off = Object.fromEntries(Object.keys(OFF).map((k) => [k, null]));
      limits.set(board, new Admission({ ...off, ...l }));
    }

    /** The store's receipts and envelopes; null where no board was ever stored. */
    async dump(): Promise<{ receipts: string[]; envelopes: string[] } | null> {
      const sql = this.ctx.storage.sql;
      if ([...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'receipts'")].length === 0) return null;
      return {
        receipts: [...sql.exec<{ body: string }>("SELECT body FROM receipts ORDER BY seq")].map((r) => r.body),
        envelopes: [...sql.exec<{ envelope: string }>("SELECT envelope FROM messages ORDER BY seq")].map((r) => r.envelope),
      };
    }

    /** The store's schema version; null where no board was ever stored. */
    async schemaVersion(): Promise<string | null> {
      const sql = this.ctx.storage.sql;
      if ([...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")].length === 0) return null;
      return [...sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'schema_version'")][0]?.v ?? null;
    }

    /**
     * Stamp this empty store with a newer schema version, as a newer build
     * would, then try to create the board on it. Returns the failure and
     * what the store holds afterwards.
     */
    async createOnNewer(version: string): Promise<{ error: string | null; tables: string[]; meta: [string, string][] }> {
      const sql = this.ctx.storage.sql;
      sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
      sql.exec("INSERT INTO meta (k, v) VALUES ('schema_version', ?)", version);
      let error: string | null = null;
      try {
        await this.create();
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      return {
        error,
        tables: [...sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")].map((r) => r.name),
        meta: [...sql.exec<{ k: string; v: string }>("SELECT k, v FROM meta ORDER BY k")].map((r) => [r.k, r.v]),
      };
    }
  };
}

/** Home A's boards. */
export const Board = testBoard();
/** Home B's boards: the same class, a second namespace. */
export const BoardB = testBoard();
type TestBoard = InstanceType<typeof Board>;

/** The value of `key` in CONFIG, as a store that works, fails or hangs would give it. */
async function config(env: Env, key: string): Promise<string | null> {
  const value = await env.CONFIG.get(key);
  if (value === "!throw") throw new Error("the store is down");
  if (value === "!busy") throw new OAuthError("slow_down", { description: "later", statusCode: 429, headers: { "retry-after": "5" } });
  if (value === "!hang") return new Promise(() => {});
  if (value?.startsWith("!slow ")) {
    await scheduler.wait(500);
    return value.slice("!slow ".length);
  }
  return value;
}

type Heard = { during: string; message: string };
const heard = (error: unknown, during: string): Heard => ({ during, message: error instanceof Error ? error.message : String(error) });
/** What the Workers of `/l` and `/h` reported. */
const WORKER_ERRORS: Heard[] = [];
/** How often their Workers read the token list. */
let tokenReads = 0;
/** The requests of their Workers' last two token checks. */
let checks: { url: string; method: string; headers: Record<string, string>; cf: unknown }[] = [];
/** What their boards reported and how often each read its policy, by board. Here, since an object's fields go when it hibernates. */
const BOARD_ERRORS = new Map<string, Heard[]>();
const POLICY_READS = new Map<string, number>();

/** The board class of a home whose policies are in CONFIG. */
function configBoard(wakeStreamMs: number) {
  const Base = boardObject<Env>({
    wasm,
    policy: storedPolicy(
      (board, env: Env) => {
        POLICY_READS.set(board, (POLICY_READS.get(board) ?? 0) + 1);
        return config(env, `policy:${board}`);
      },
      { hosted: true, maxAgeMs: 1_000 },
    ),
    wakeStreamMs,
    onError: (e, { board, during }) => {
      BOARD_ERRORS.set(board, [...(BOARD_ERRORS.get(board) ?? []), heard(e, during)]);
      throw new Error("onError is down");
    },
  });
  return class extends Base {
    readonly #instance = crypto.randomUUID();

    async storage(): Promise<{ tables: string[]; instance: string }> {
      return { tables: tableNames(this.ctx.storage.sql), instance: this.#instance };
    }

    async sockets(): Promise<unknown[]> {
      return attachments(this.ctx);
    }

    async reset(): Promise<void> {
      this.ctx.abort("test reset");
    }

    async errors(board: string): Promise<{ errors: Heard[]; reads: number }> {
      return { errors: BOARD_ERRORS.get(board) ?? [], reads: POLICY_READS.get(board) ?? 0 };
    }

    async setRow(name: string, value: string | null): Promise<void> {
      const { sql } = this.ctx.storage;
      sql.exec("CREATE TABLE IF NOT EXISTS _cv_host (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
      sql.exec("DELETE FROM _cv_host WHERE name = ?", name);
      if (value !== null) sql.exec("INSERT INTO _cv_host (name, value) VALUES (?, ?)", name, value);
    }

    async setFull(full: boolean): Promise<void> {
      const { sql } = this.ctx.storage;
      sql.exec("DROP TRIGGER IF EXISTS test_full");
      if (full) sql.exec("CREATE TRIGGER test_full BEFORE INSERT ON _cv_host WHEN NEW.name = 'policy' BEGIN SELECT RAISE(ABORT, 'the table is full'); END");
    }

    async storedPolicy(): Promise<string | null> {
      const row = this.ctx.storage.sql.exec("SELECT value FROM _cv_host WHERE name = 'policy'").toArray()[0];
      return row === undefined ? null : String(row.value);
    }
  };
}

export const LiveBoard = configBoard(3_000);
export const SleepyBoard = configBoard(25_000);
type ConfigBoard = InstanceType<typeof LiveBoard>;

const worker = (boards: (env: Env) => Namespace, origin: string | undefined, signCards = false, name?: ServerNameOption<Env>, allowedOriginHostnames?: string[]) =>
  boardWorker<Env, { broken?: boolean }>({
    boards,
    origin: () => origin,
    ...(name !== undefined && { name }),
    ...(allowedOriginHostnames && { allowedOriginHostnames }),
    ...(signCards && {
      cardSigner: () => ({ kid: "test-card-key", sign: (message: Uint8Array) => new Uint8Array(sign(null, message, cardKey)) }),
    }),
    authorizationServers: () => ["https://issuer.test"],
    identify: (auth, props) => {
      if (props.broken) throw new Error("identify is misconfigured");
      // Whichever of a board's addresses the token is for, identify gets the board's own.
      if (!/\/boards\/[^/]+$/.test(auth.audience)) throw new Error(`identify was given ${auth.audience}`);
      return auth.userId;
    },
    validateToken: () => async (resource, token) => {
      // A check that cannot decide: the resource server must fail closed (503).
      if (token === THROWING_TOKEN) throw new Error("token check unavailable");
      // A valid token whose props make the fixture's identify throw.
      if (token === "tok-broken") {
        return { props: { broken: true }, audience: resource, userId: "alice", clientId: "test-client", scope: [] };
      }
      // Issued for some other resource: the resource server must refuse it.
      if (token === "tok-elsewhere") {
        return { props: {}, audience: "https://elsewhere.test/boards/x", userId: "alice", clientId: "test-client", scope: [] };
      }
      // Issued for the address of the board's MCP endpoint, whatever is asked.
      if (token === "tok-mcp-only") {
        return { props: {}, audience: `${resource.replace(/\/mcp$/, "")}/mcp`, userId: "alice", clientId: "test-client", scope: [] };
      }
      // Issued for one board's resource: refused at every other one.
      const bound = boardTokenOf(token);
      if (bound) {
        const audience = resource.replace(/\/boards\/[^/]+/, `/boards/${bound.board}`);
        return { props: {}, audience, userId: bound.agent, clientId: "test-client", scope: [] };
      }
      // Three parts: a JWT, for the standalone package's own check.
      if (token.split(".").length === 3) return resourceValidator(checkJwt)(resource, token);
      // `{token}~{seconds}`: the token, expiring at that Unix time.
      const [name, exp] = token.split("~") as [string, string?];
      const agent = TOKENS[name];
      if (agent === undefined) return null;
      const expiry = exp === undefined ? {} : { expiresAt: Number(exp) };
      return { props: {}, audience: resource, userId: agent, clientId: "test-client", scope: [], ...expiry };
    },
  });

/** The Worker of a home whose token list is in CONFIG. */
const configWorker = (boards: (env: Env) => Namespace, origin: string) =>
  boardWorker<Env>({
    boards,
    origin,
    authorizationServers: () => ["https://issuer.test"],
    validateToken: (env, { url, method, headers, cf }) => {
      checks = [...checks.slice(-1), { url, method, headers: Object.fromEntries(headers), cf }];
      const validate = resourceValidator(
        staticTokens(async () => {
          tokenReads++;
          return loadTokens((await config(env, "tokens")) ?? "");
        }),
      );
      return async (resource, token) => {
        if (token === "tok-unlisted" && !resource.endsWith("/mcp")) throw new Error("the resource is not listed");
        if ((token === "tok-foreign" || token === "tok-limited") && !resource.endsWith("/mcp")) throw new OAuthError("invalid_token", { description: "issued for another resource" });
        if (token === "tok-limited") throw new OAuthError("temporarily_unavailable", { description: "ask later", statusCode: 429, headers: { "Retry-After": "7" } });
        return validate(resource, token);
      };
    },
    name: () => {
      throw new Error("no names today");
    },
    onError: (e, { during }) => {
      WORKER_ERRORS.push(heard(e, during));
      throw new Error("onError is down");
    },
  });

const HOMES = {
  a: { prefix: "", origin: "https://a.home.test", boards: (env: Env) => env.BOARDS },
  b: { prefix: "/b", origin: "https://b.home.test", boards: (env: Env) => env.BOARDS_B },
  c: { prefix: "/c", origin: "https://a.home.test", boards: (env: Env) => env.BOARDS },
  s: { prefix: "/s", origin: "https://s.home.test", boards: (env: Env) => env.SIGNED },
  l: { prefix: "/l", origin: "https://l.home.test", boards: (env: Env) => env.LIVE },
  h: { prefix: "/h", origin: "https://h.home.test", boards: (env: Env) => env.SLEEPY },
};
const apps = {
  a: worker(HOMES.a.boards, HOMES.a.origin),
  b: worker(HOMES.b.boards, HOMES.b.origin, true, (_env, board) => `b-${board.slice(-8).toLowerCase()}`),
  c: worker(HOMES.c.boards, undefined),
  s: worker(
    HOMES.s.boards,
    HOMES.s.origin,
    false,
    () => {
      throw new Error("no names today");
    },
    ["app.example", "moz-extension://*"],
  ),
  l: configWorker(HOMES.l.boards, HOMES.l.origin),
  h: configWorker(HOMES.h.boards, HOMES.h.origin),
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Create a host-signed board and send one message on it, over RPC.
    if (request.method === "POST" && url.pathname === "/test/signed") {
      const { board, key } = await createBoard(env.SIGNED);
      const sent = await env.SIGNED.getByName(board).send("alice", {
        v: 1,
        board,
        message_id: "m1",
        recipient: "bob",
        kind: "message",
        payload: {},
      });
      return Response.json({ board, key, sent });
    }
    if (request.method === "GET" && url.pathname === "/test/spans") return Response.json(SPANS);
    if (request.method === "GET" && url.pathname === "/test/defaults") {
      const refused = async (boards: Namespace) => {
        const { board } = await createBoard(boards);
        const reads = await Promise.all(Array.from({ length: 60 }, () => boards.getByName(board).ready("alice")));
        return reads.filter((r) => (r as { error?: unknown }).error === "rate_limited").length;
      };
      return Response.json({ defaults: await refused(env.SIGNED), off: await refused(env.UNLIMITED) });
    }
    if (request.method === "POST" && url.pathname === "/test/nopolicy") {
      return Response.json({ error: await createBoard(env.UNLIMITED, NO_POLICY_BOARD).then(() => null, String) });
    }
    if (request.method === "POST" && url.pathname === "/test/options") {
      const { wakeStreamMs, maxAgeMs } = (await request.json()) as { wakeStreamMs?: number | null; maxAgeMs?: number };
      try {
        boardObject<Env>({ wasm, policy: storedPolicy(() => null, { maxAgeMs }), wakeStreamMs });
        return Response.json({ error: null });
      } catch (e) {
        return Response.json({ error: String(e) });
      }
    }
    const name = (["b", "c", "s", "l", "h"] as const).find((n) => url.pathname.startsWith(`/${n}/`)) ?? "a";
    const home = HOMES[name];
    url.pathname = url.pathname.slice(home.prefix.length) || "/";
    const boards = home.boards(env);
    const locator = (board: string) => `${home.origin}/boards/${board}`;

    if (request.method === "POST" && url.pathname === "/test/boards") {
      try {
        const created = await createBoard(boards, url.searchParams.get("id") ?? undefined);
        return Response.json({ ...created, locator: locator(created.board) });
      } catch (e) {
        return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
      }
    }
    if (name === "l" || name === "h") {
      if (request.method === "POST" && url.pathname === "/test/config") {
        const { key, value } = (await request.json()) as { key: string; value: string | null };
        await (value === null ? env.CONFIG.delete(key) : env.CONFIG.put(key, value));
        return new Response(null, { status: 204 });
      }
      if (request.method === "GET" && url.pathname === "/test/errors") return Response.json(WORKER_ERRORS);
      if (request.method === "GET" && url.pathname === "/test/reads") return Response.json(tokenReads);
      if (request.method === "GET" && url.pathname === "/test/checks") return Response.json(checks);
      const errors = /^\/test\/boards\/([^/]+)\/errors$/.exec(url.pathname);
      if (errors) return Response.json(await (boards.getByName(errors[1]!) as unknown as ConfigBoard).errors(errors[1]!));
      const row = /^\/test\/boards\/([^/]+)\/row$/.exec(url.pathname);
      if (row && request.method === "POST") {
        const { name, value } = (await request.json()) as { name: string; value: string | null };
        await (boards.getByName(row[1]!) as unknown as ConfigBoard).setRow(name, value);
        return new Response(null, { status: 204 });
      }
      const kept = /^\/test\/boards\/([^/]+)\/(full|policy)$/.exec(url.pathname);
      if (kept) {
        const board = boards.getByName(kept[1]!) as unknown as ConfigBoard;
        if (kept[2] === "policy") return Response.json(await board.storedPolicy());
        await board.setFull(((await request.json()) as { full: boolean }).full);
        return new Response(null, { status: 204 });
      }
    }
    const hook = /^\/test\/boards\/([^/]+)\/(knobs|limits|dump|prepare|move|import|release|schema|newer|storage|sockets|reset|pad)$/.exec(url.pathname);
    if (hook) {
      const [, board, what] = hook as unknown as [string, string, string];
      const stub = boards.getByName(board) as unknown as TestBoard;
      try {
        if (what === "limits" && request.method === "POST") {
          await stub.limits(board, (await request.json()) as Partial<Limits>);
          return new Response(null, { status: 204 });
        }
        if (what === "knobs" && request.method === "POST") {
          await stub.knobs(board, (await request.json()) as Knobs);
          return new Response(null, { status: 204 });
        }
        if (what === "dump" && request.method === "GET") {
          const dump = await stub.dump();
          return dump === null ? Response.json({ error: "no store" }, { status: 404 }) : Response.json(dump);
        }
        if (what === "move" && request.method === "POST") {
          const { locator: dest, to } = (await request.json()) as { locator: string; to?: string };
          return Response.json(await stub.move(dest, locator(board), to));
        }
        if (what === "prepare" && request.method === "POST") {
          return Response.json({ key: await stub.prepareImport() });
        }
        if (what === "import" && request.method === "POST") {
          const body = (await request.json()) as { export: string; locator?: string; sealedSeed?: string };
          return Response.json(await stub.import(board, body.export, body.locator ?? locator(board), body.sealedSeed));
        }
        if (what === "schema" && request.method === "GET") {
          return Response.json({ version: await stub.schemaVersion() });
        }
        if (what === "storage" && request.method === "GET") return Response.json(await stub.storage());
        if (what === "sockets" && request.method === "GET") return Response.json(await stub.sockets());
        if (what === "reset" && request.method === "POST") {
          // The object stops under the call.
          await stub.reset().catch(() => {});
          return new Response(null, { status: 204 });
        }
        if (what === "pad" && request.method === "POST") {
          await stub.pad(((await request.json()) as { bytes: number }).bytes);
          return new Response(null, { status: 204 });
        }
        if (what === "newer" && request.method === "POST") {
          const { version } = (await request.json()) as { version: string };
          return Response.json(await stub.createOnNewer(version));
        }
        if (what === "release" && request.method === "POST") {
          await stub.releaseKey();
          return new Response(null, { status: 204 });
        }
      } catch (e) {
        // Only an operator call the object refused becomes a 409; anything
        // else is a failure of the test deployment and is thrown.
        const refusal = parseRefusal(e);
        if (!refusal) throw e;
        return Response.json({ refused: refusal.response, during: refusal.during }, { status: 409 });
      }
    }
    const host = request.headers.get("x-test-host");
    if (host !== null) url.href = `https://${host}${url.pathname}${url.search}`;
    return apps[name].fetch!(new Request(url, request), env, ctx);
  },
} satisfies ExportedHandler<Env>;
