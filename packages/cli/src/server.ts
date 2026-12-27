// The server of the Bun guide (docs/hosts/bun.mdx) over a setup: for every
// board the MCP tools, the home record, the wake stream and the A2A
// projection, on one port.

import { a2aHandler } from "@caravanserai/core/a2a";
import { homeHandler } from "@caravanserai/core/home";
import type { BoardHost } from "@caravanserai/core/host";
import { MAX_BODY_BYTES, mcpHandler } from "@caravanserai/core/mcp";
import { type WakeData, wakeHandler } from "@caravanserai/core/wake";
import { authenticate, standalonePolicy, staticTokens } from "@caravanserai/standalone";
import { locatorOf, originOf } from "./address";
import { openHost, readPlaces } from "./boards";
import { CliError, commandLine, errorCode, reason } from "./output";
import type { Setup } from "./setup";

/** How long the answers already on their way have to get out when the server stops. */
const DRAIN_MS = 2_000;
const MCP_PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})\/mcp$/;

export interface ServerOptions extends Setup {
  wasm: Uint8Array<ArrayBuffer>;
  hostname: string;
  /** 0 for any free port. */
  port: number;
  /** Gets each warning and each failure the server handles on its own, as one line. */
  log: (line: string) => void;
}

export interface Running {
  /** Where it listens, `http://<host>:<port>`. */
  origin: string;
  /** The boards it has, those that have moved away included. */
  boards: string[];
  /** Take no new connection, finish what runs, close every store and let the directory go. */
  stop(): Promise<void>;
}

/** Throw if a board without an address in server.json has signed a home record all the same. */
function checkNoAddress(setup: Setup): void {
  for (const { board, record, movedTo } of readPlaces(setup.paths.boards).places) {
    if (!record || movedTo !== undefined) continue;
    const origin = originOf(record.home, board);
    throw new CliError(
      origin === undefined
        ? `the home record of board ${board} names ${record.home}, a home this command does not serve`
        : `${setup.paths.settings} has no url, but board ${board} is signed for ${origin}. Finish with: ${commandLine("init", setup.paths.root, `--url ${origin}`)}`,
    );
  }
}

/** Throw if `home`, which `board` is signed for, is not at `url`. */
function checkHome(board: string, home: string, url: string): void {
  if (home === locatorOf(url, board)) return;
  throw new CliError(`board ${board} is signed for ${originOf(home, board) ?? home}, not for ${url}. A board keeps the address it was signed for until it is moved, so put that one back as "url"`);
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

/** Start the server. Throws, with nothing left running, when it cannot serve the setup. */
export async function startServer(options: ServerOptions): Promise<Running> {
  const { paths, config, hostname, log } = options;
  const { url } = options.settings;
  if (url === undefined) checkNoAddress(options);
  const tokens = staticTokens(options.tokens);
  const locator = url === undefined ? undefined : (board: string) => locatorOf(url, board);
  const host = await openHost({
    dir: paths.boards,
    wasm: options.wasm,
    policy: () => standalonePolicy(config, { tokens, warn: log }),
    onError: (e, { board, during }) => log(`board ${board}: ${during} failed: ${reason(e)}`),
    warn: log,
    ...(locator && { locator }),
  });
  try {
    if (host.boards().length === 0) {
      // Why a board failed to open has gone to the log.
      throw new CliError(host.unavailable().size > 0 ? `no board in ${paths.boards} can be served` : `there is no board in ${paths.boards}`);
    }
    if (url !== undefined) {
      // A signature is permanent, so look at every board before any of them signs.
      for (const { board, record, movedTo } of readPlaces(paths.boards).places) {
        if (record && movedTo === undefined) checkHome(board, record.home, url);
      }
      await signRecords(host, url);
    }

    // A static token is checked against the board in the resource's path. The
    // host in it is not looked at, so a board with no address has one too.
    const check = (token: string, board: string) => authenticate(tokens, locatorOf(url ?? "https://localhost", board))(token);
    const failed = (what: string) => (e: unknown, during?: string) => log(`${what}: ${during ?? "request"} failed: ${reason(e)}`);
    const home = homeHandler(host, { onError: (e, board) => failed(`home record of board ${board}`)(e) });
    const wake = wakeHandler({ host, authenticate: check, onError: failed("wake stream") });
    const a2a = a2aHandler({ host, authenticate: check, onError: failed("A2A"), ...(locator && { locator }) });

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
          const streamed = await wake.fetch(req, server);
          if (streamed !== undefined) return streamed ?? undefined; // null: upgraded
          const answer = (await home(req)) ?? (await a2a(req));
          if (answer !== undefined) return answer;
          const board = MCP_PATH.exec(new URL(req.url).pathname)?.[1];
          if (board !== undefined) return mcpHandler({ host, board, authenticate: check, onError: failed("MCP") })(req);
          return new Response("Not Found", { status: 404 });
        },
      });
    } catch (e) {
      // Not the host it was given, nor Bun's message, which names it.
      throw new CliError(`cannot listen on port ${options.port} (${errorCode(e) ?? "no reason given"}): the port is taken, or the host is not an address of this machine`);
    }

    return {
      origin: `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port}`,
      boards: host.boards(),
      async stop() {
        // Stop listening first. Closing the host then finishes the writes that
        // run and closes the wake streams, and the last answers get out.
        const drained = server.stop();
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
