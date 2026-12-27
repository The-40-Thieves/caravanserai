#!/usr/bin/env node
// caravanserai-stdio: for an MCP client that can only start a local command,
// the connection to a board that is served elsewhere. It opens no board, so
// any number of them can run against one.
//
// While it serves a client, stdout has protocol messages only, and everything
// else goes to stderr. The exit codes are those of the caravanserai command. It
// imports node: modules and its own files alone, and runs on Bun and on Node
// 22.18 or newer, but not on Node 23 before 23.6.

import { parseArgs } from "node:util";
import { bridge, within } from "./bridge.ts";
import { boardUrl, fromEnv, fromFile, type TokenSource } from "./target.ts";

const DEFAULT_ENV = "BOARD_TOKEN";

const HELP = `Connect an MCP client that can only start a local command to a board that is served.

Usage: caravanserai-stdio <url> [options]

<url> is the board's MCP URL. The client starts this command and talks to it
over stdin and stdout. It ends when the client closes stdin.

Options:
  --token-file <path>  A file with the agent's token, that only you can open. It is
                       read again when the board refuses the token
  --token-env <name>   The environment variable with the agent's token. Default: ${DEFAULT_ENV}
  -h, --help           Print this help`;

/** A failure to tell in one line, with the exit code: 2 for a command line that is wrong. */
class Refused extends Error {
  readonly code: 1 | 2;

  constructor(message: string, code: 1 | 2) {
    super(message);
    this.code = code;
  }
}

/** A command line that is wrong. No message has anything that was given: it could be a token. */
const usage = (message: string) => new Refused(`${message}. Run it with --help to see what it takes`, 2);

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The board and the token that the command line names, or "help" when it asks for that. */
function read(argv: string[]): { url: URL; token: TokenSource } | "help" {
  const { tokens } = parseArgs({
    args: argv,
    options: { "token-file": { type: "string" }, "token-env": { type: "string" }, help: { type: "boolean", short: "h" } },
    // Its own errors can repeat a value.
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const urls: string[] = [];
  const given = new Map<string, string>();
  let help = false;
  for (const arg of tokens) {
    if (arg.kind === "positional") urls.push(arg.value);
    if (arg.kind !== "option") continue;
    if (arg.name === "help" && arg.value === undefined) help = true;
    else if (arg.name === "token") throw usage("a token is never given on the command line, where other programs can read it. Use --token-file or --token-env");
    else if (arg.name !== "token-file" && arg.name !== "token-env") throw usage(`argument ${arg.index + 1} is an option it does not have`);
    else if (!arg.value || (!arg.inlineValue && arg.value.startsWith("-"))) throw usage(`--${arg.name} needs a value`);
    else if (given.has(arg.name)) throw usage(`--${arg.name} is given twice`);
    else given.set(arg.name, arg.value);
  }
  if (help) return "help";
  const [text] = urls;
  if (text === undefined) throw usage("the board's MCP URL is missing");
  if (urls.length > 1) throw usage("it takes one URL, and there is another argument");
  let url: URL;
  try {
    url = boardUrl(text);
  } catch (e) {
    throw usage(`the board's URL ${reason(e)}`);
  }
  const file = given.get("token-file");
  const env = given.get("token-env");
  if (file !== undefined && env !== undefined) throw usage("give at most one of --token-file and --token-env");
  if (env !== undefined && !/^[A-Za-z_]\w*$/.test(env)) throw usage("--token-env must be the name of an environment variable, not a token");
  return { url, token: file === undefined ? fromEnv(env ?? DEFAULT_ENV) : fromFile(file) };
}

/**
 * How many bytes still go to stderr. A client need not read it, and a write to
 * a full pipe, which holds 64 KiB, can block the whole command.
 */
let left = 48 * 1024;
/** Resolves when every line so far is out on stderr. */
let said = Promise.resolve();
/** Write one line to stderr. */
function say(line: string): void {
  if (left <= 0) return;
  let text = `caravanserai-stdio: ${line}\n`;
  left -= Buffer.byteLength(text);
  if (left <= 0) text += "caravanserai-stdio: this was the last line, as a client that does not read them would block the command\n";
  said = said.then(() => new Promise((done) => process.stderr.write(text, () => done())));
}

// The client may have closed stderr, and the bridge goes on without it. Without stdout there is nobody to answer.
process.stderr.on("error", () => {});
process.stdout.on("error", () => process.exit(0));
// SIGBREAK is Ctrl-Break on Windows, which has no SIGTERM to catch.
for (const signal of process.platform === "win32" ? (["SIGINT", "SIGBREAK"] as const) : (["SIGINT", "SIGTERM"] as const)) process.on(signal, () => process.exit(0));

let code = 0;
try {
  const args = read(process.argv.slice(2));
  if (args === "help") {
    await new Promise<void>((done) => process.stdout.write(`${HELP}\n`, () => done()));
  } else {
    let bearer: string;
    try {
      bearer = args.token.read();
    } catch (e) {
      throw new Refused(reason(e), 1);
    }
    await bridge({ ...args, bearer, input: process.stdin, output: process.stdout, log: say });
  }
} catch (e) {
  if (!(e instanceof Refused)) throw e;
  code = e.code;
  say(e.message);
}
// A client that does not read stderr does not keep the command.
await within(1_000, said);
process.exit(code);
