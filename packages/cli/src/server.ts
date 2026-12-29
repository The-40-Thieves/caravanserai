// The server of the Bun guide (docs/hosts/bun.mdx) over a setup: for every
// board the MCP tools, the home record, the wake stream and the A2A
// projection, on one port.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { a2aHandler } from "@caravanserai/core/a2a";
import { homeHandler } from "@caravanserai/core/home";
import type { BoardHost } from "@caravanserai/core/host";
import { MAX_BODY_BYTES, mcpHandler } from "@caravanserai/core/mcp";
import { type WakeData, wakeHandler } from "@caravanserai/core/wake";
import { authenticate, livePolicy, liveTokens, loadConfig, loadTokens } from "@caravanserai/standalone";
import { isHomeAt, locatorOf, originOf } from "./address";
import { openHost, type Place, readPlaces } from "./boards";
import { removeInForce, writeInForce } from "./in-force";
import { type Watched, watchFiles } from "./live";
import { CliError, commandLine, errorCode, reason } from "./output";
import { loadBytes, type Setup, type SetupPaths } from "./setup";

/** How long the requests that run have to finish when the server stops, and then how long the last answers have to get out. */
const DRAIN_MS = 2_000;
const MCP_PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})\/mcp$/;

export interface ServerOptions extends Setup {
  wasm: Uint8Array<ArrayBuffer>;
  hostname: string;
  /** 0 for any free port. */
  port: number;
  /** Gets each warning and each failure the server handles on its own, as one line. */
  log: (line: string) => void;
  /** When it is aborted before the server listens, the start throws its reason. */
  signal?: AbortSignal;
}

export interface Running {
  /** Where it listens, `http://<host>:<port>`. */
  origin: string;
  /** The boards it has, those that have moved away included. */
  boards: string[];
  /** Take no new connection, finish what runs, close every store and let the directory go. */
  stop(): Promise<void>;
}

/**
 * Throw unless a board is at `url`, the address in server.json, or has none
 * when that is undefined. A board that has signed no home record gets the
 * address at the next start, and one that has moved away needs none.
 */
export function checkPlace(paths: SetupPaths, { board, record, movedTo }: Place, url: string | undefined): void {
  if (!record || movedTo !== undefined) return;
  if (url !== undefined) return checkHome(board, record.home, url);
  const origin = originOf(record.home, board);
  throw new CliError(
    origin === undefined
      ? `the home record of board ${board} names ${record.home}, a home this command does not serve`
      : `${paths.settings} has no url, but board ${board} is signed for ${origin}. Finish with: ${commandLine("init", [paths.root], { url: origin })}`,
  );
}

/** Throw if a board without an address in server.json has signed a home record all the same. */
function checkNoAddress({ paths }: Setup): void {
  for (const place of readPlaces(paths.boards).places) checkPlace(paths, place, undefined);
}

/** Throw if `home`, which `board` is signed for, is not at `url`. */
function checkHome(board: string, home: string, url: string): void {
  if (isHomeAt(home, board, url)) return;
  throw new CliError(`board ${board} is signed for ${originOf(home, board) ?? home}, not for ${url}. A board keeps the address it was signed for until it is moved, so put that one back as "url"`);
}

/**
 * Look at the boards in `dir` before any of them signs a home record, which
 * is permanent. `check` gets each board that has one, with its home, and
 * throws to refuse it. A store that cannot be read may name another address,
 * so while there is one no board gets a first record. `opened` is what the
 * host on `dir` has: only those can sign. Ask it first, because its start
 * also settles an import that was cut short.
 */
export function checkBoards(dir: string, opened: readonly string[], check: (board: string, home: string) => void): void {
  const { places, failed } = readPlaces(dir);
  const live = places.filter(({ movedTo }) => movedTo === undefined);
  for (const { board, record } of live) if (record) check(board, record.home);
  const unsigned = live.find(({ board, record }) => record === undefined && opened.includes(board));
  const [unread] = failed;
  if (unsigned && unread) {
    throw new CliError(`board ${unread[0]} cannot be read, so nobody can tell which address it is signed for: ${unread[1]}. Board ${unsigned.board} would be signed for good, so repair or remove the other one first`);
  }
}

/** Sign the home record of each board that has none, and throw if one names another address than `url`. */
export async function signRecords(host: BoardHost, url: string): Promise<void> {
  for (const board of host.boards()) {
    if (host.moved(board) !== undefined) continue;
    let text: string;
    try {
      text = await host.home(board);
    } catch (e) {
      throw new CliError(`board ${board} cannot give its home record: ${reason(e)}`);
    }
    checkHome(board, (JSON.parse(text) as { home: string }).home, url);
  }
}

/** How long until a failure that lasts is said again. */
const AGAIN_MS = 60_000;

/**
 * What to do after each look: say in `boards` what is in force, when that is
 * new or a command has removed the file to ask. While a read of the policy is
 * under way, what the file says of the policy may stay: a command believes
 * only a file that was written after it removed the one before. A failure is
 * over at the next look when a program was only reading the file, so it is
 * logged from the second in a row on.
 */
function sayInForce(boards: string, log: (line: string) => void): (inForce: readonly (Uint8Array | undefined)[]) => void {
  let said: readonly (Uint8Array | undefined)[] = [];
  let failures = 0;
  let logged = -Infinity;
  return ([tokens, policy]) => {
    if (tokens === said[0] && (policy === undefined || policy === said[1]) && existsSync(join(boards, "in-force.json"))) return;
    try {
      writeInForce(boards, tokens!, policy);
      said = [tokens, policy];
      failures = 0;
      logged = -Infinity;
    } catch (e) {
      if (++failures < 2 || performance.now() - logged < AGAIN_MS) return;
      logged = performance.now();
      log(`${join(boards, "in-force.json")} cannot be written (${errorCode(e) ?? reason(e)}), so the commands cannot tell what is in force`);
    }
  };
}

/** Start the server. Throws, with nothing left running, when it cannot serve the setup. */
export async function startServer(options: ServerOptions): Promise<Running> {
  const { paths, config, hostname, log } = options;
  const { url } = options.settings;
  if (url === undefined) checkNoAddress(options);
  const tokens = liveTokens(options.tokens, { warn: log });
  const policy = livePolicy(config, { tokens: tokens.check, warn: log });
  const locator = url === undefined ? undefined : (board: string) => locatorOf(url, board);
  const host = await openHost({
    dir: paths.boards,
    wasm: options.wasm,
    policy: policy.policy,
    onError: (e, { board, during }) => log(`board ${board}: ${during} failed: ${reason(e)}`),
    warn: log,
    ...(locator && { locator }),
  });
  try {
    if (host.boards().length === 0) {
      // Why a board failed to open has gone to the log.
      throw new CliError(host.unavailable().size > 0 ? `no board in ${paths.boards} can be served` : `there is no board in ${paths.boards}`);
    }
    // Again, for an import that the start of the host has finished.
    if (url === undefined) checkNoAddress(options);
    else checkBoards(paths.boards, host.boards(), (board, home) => checkHome(board, home, url));

    // A static token is checked against the board in the resource's path. The
    // host in it is not looked at, so a board with no address has one too.
    const check = (token: string, board: string) => authenticate(tokens.check, locatorOf(url ?? "https://localhost", board))(token);
    const failed = (what: string) => (e: unknown, during?: string) => log(`${what}: ${during ?? "request"} failed: ${reason(e)}`);
    const home = homeHandler(host, { onError: (e, board) => failed(`home record of board ${board}`)(e) });
    const wake = wakeHandler({ host, authenticate: check, onError: failed("wake stream") });
    const a2a = a2aHandler({ host, authenticate: check, onError: failed("A2A"), ...(locator && { locator }) });

    const route = async (req: Request, server: Bun.Server<WakeData>): Promise<Response | undefined> => {
      const streamed = await wake.fetch(req, server);
      if (streamed !== undefined) return streamed ?? undefined; // null: upgraded
      const answer = (await home(req)) ?? (await a2a(req));
      if (answer !== undefined) return answer;
      const board = MCP_PATH.exec(new URL(req.url).pathname)?.[1];
      if (board !== undefined) {
        let longer = false;
        const authenticate = async (token: string, on: string) => {
          const who = await check(token, on);
          // An `inbox` call that waits sends nothing for up to 50 seconds, and
          // Bun's documented limit is 10. More only for a caller whose whole
          // request is in and whose token is good.
          if (who) {
            longer = true;
            server.timeout(req, 75);
          }
          return who;
        };
        try {
          return await mcpHandler({ host, board, authenticate, onError: failed("MCP") })(req);
        } finally {
          // The limit is the connection's, which outlives the answer.
          if (longer) server.timeout(req, 10);
        }
      }
      return new Response("Not Found", { status: 404 });
    };
    /** The requests that have no answer yet. */
    const running = new Set<Promise<unknown>>();

    if (options.signal) {
      // Nothing above waits for the system, so an order to stop that came meanwhile is heard only now.
      await new Promise((heard) => setImmediate(heard));
      options.signal.throwIfAborted();
    }
    let server: Bun.Server<WakeData>;
    try {
      server = Bun.serve<WakeData>({
        hostname,
        port: options.port,
        maxRequestBodySize: 2 * MAX_BODY_BYTES,
        // An error page would show source code to whoever caused it.
        development: false,
        websocket: wake.websocket,
        async fetch(req, server) {
          const answer = route(req, server);
          running.add(answer);
          try {
            return await answer;
          } finally {
            running.delete(answer);
          }
        },
      });
    } catch (e) {
      // Not the host it was given, nor Bun's message, which names it.
      throw new CliError(`cannot listen on port ${options.port} (${errorCode(e) ?? "no reason given"}): the port is taken, or the host is not an address of this machine`);
    }

    // Only now: a server that could not listen has signed nothing. A request
    // that comes in before this is done signs the same record.
    if (url !== undefined) {
      try {
        await signRecords(host, url);
      } catch (e) {
        await server.stop(true);
        throw e;
      }
    }

    // The list first, so that neither a mistake in the policy nor a read of it
    // that never ends holds up a revocation, and no request is judged by an old
    // list and a new policy when a look has seen both.
    const files: Watched[] = [
      {
        path: paths.tokens,
        bytes: options.bytes.tokens,
        take(bytes) {
          const { value } = loadBytes(paths.tokens, bytes, (text) => {
            const list = loadTokens(text);
            tokens.replace(list);
            return list;
          });
          const what = value.length === 0 ? ". It has no token, so nobody can connect" : `, with ${value.length} ${value.length === 1 ? "token" : "tokens"}`;
          return `${paths.tokens}: the version just read is in force${what}`;
        },
        kept: "The version before it stays in force, so a token you took out of the file still works",
      },
      {
        path: paths.policy,
        bytes: options.bytes.policy,
        take(bytes) {
          loadBytes(paths.policy, bytes, (text) => policy.replace(loadConfig(text)));
          return `${paths.policy}: the version just read is in force`;
        },
        kept: "The version before it stays in force, so a row you took out of the file still counts",
      },
      {
        // Never taken, only told: the first address a board signs is permanent. The next start checks the text.
        path: paths.settings,
        bytes: options.bytes.settings,
        take: () => `${paths.settings} has changed. A running server keeps the address it started with. The first address a board is signed for is permanent, so be sure of it before you restart the server`,
        kept: "This server keeps the address it started with",
      },
    ];
    const looks = watchFiles({ files, log, after: sayInForce(paths.boards, log) });

    return {
      origin: `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port}`,
      boards: host.boards(),
      async stop() {
        // Stop listening first, and let the requests that run finish: a host
        // that is closed refuses them. Closing it then closes the wake
        // streams, and the last answers get out.
        const drained = server.stop();
        // An `inbox` call that waits is answered now.
        host.endHolds();
        const late = Bun.sleep(DRAIN_MS);
        let over = false;
        void late.then(() => (over = true));
        while (running.size > 0 && !over) await Promise.race([Promise.allSettled(running), late]);
        // While the host still has the boards, so that this never removes what
        // the next server says. This does not wait for a read that hangs.
        await looks.stop();
        removeInForce(paths.boards);
        await host.close();
        await Promise.race([drained, Bun.sleep(DRAIN_MS)]);
        await server.stop(true);
      },
    };
  } catch (e) {
    await host.close();
    throw e;
  }
}
