// The command line of the live run, and which addresses it may contact. An
// error names an option, never the value it was given, which could be a token
// typed in the wrong place.

import { parseArgs } from "node:util";
import { isHomeOf, usableKey } from "../verify";

export const PROGRAM = "caravanserai-conformance";

/** A command line that is wrong. */
export class UsageError extends Error {}

export interface Args {
  /** The MCP endpoint. */
  url: URL;
  board: string;
  /** The board's key_id, from the ticket or as it was given. */
  key: string;
  /** The home locator of the ticket. */
  home?: string;
  /** The directory with the token files. */
  tokens?: string;
  otherBoard?: string;
  homeUrl: URL;
  /** The wake stream, without the agent ID. */
  wakeUrl: URL;
  policyIsSet: boolean;
  json: boolean;
}

/** Every option. One without a `value` is a switch. */
export const OPTIONS: Record<string, { value?: string; help: string }> = {
  url: { value: "MCP URL", help: "The MCP endpoint to test" },
  "test-board": { value: "board ID", help: "The board to write to. Only name a board made for this. Everything written to it stays for good" },
  ticket: { value: "ticket", help: "The board's ticket (caravanserai:1/...). It has the board key and the address of the home" },
  key: { value: "board key", help: "The board key alone (ed25519:...), in place of --ticket" },
  tokens: { value: "directory", help: "A directory with lead.token, worker.token, reviewer.token and outsider.token, and, for more checks, restricted.token, bad-subject.token and failing.token. Without it the tokens come from the environment: CARAVANSERAI_LEAD_TOKEN and so on" },
  "other-board": { value: "board ID", help: "A second test board on the same server, for the restricted token" },
  "home-url": { value: "URL", help: "Where the home record is. Default: /boards/<board>/home beside --url" },
  "wake-url": { value: "URL", help: "The wake stream without the agent ID, as an https URL. Default: /boards/<board>/partyline/wake beside --url" },
  "policy-is-set": { help: "Run although whoami does not list the expected edges" },
  json: { help: "Print the report as JSON" },
};

const columns = (rows: [string, string][]): string => {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`).join("\n");
};

export const HELP = [
  "Test a caravanserai server from outside, against section 16 of the spec.",
  `Usage: ${PROGRAM} --url <MCP URL> --test-board <board ID> (--ticket <ticket> | --key <board key>) [options]`,
  `It writes messages, cards and receipts to the board, and they cannot be
deleted. It empties the inboxes of the four agents. Use a board that is made
for this and that nobody else uses, and make one run at a time. README.md says
how to set one up.`,
  `Options:\n${columns([...Object.entries(OPTIONS).map(([name, o]): [string, string] => [`--${name}${o.value === undefined ? "" : ` <${o.value}>`}`, o.help]), ["-h, --help", "Print this help"]])}`,
  `Exit codes:\n${columns([
    ["0", "Nothing failed, and at least one item passed"],
    ["1", "At least one item failed"],
    ["2", "The arguments are wrong, the run could not be made to its end, a check did not get its answer, or no item passed"],
  ])}`,
].join("\n\n");

const usage = (message: string) => new UsageError(`${message}. For what it takes, run: ${PROGRAM} --help`);

/** A board ID: a ULID, whose first character is 7 at most. */
const ID = "[0-7][0-9A-HJKMNP-TV-Z]{25}";
const BOARD_ID = new RegExp(`^${ID}$`);
/** The hosts of this machine, as a URL parser writes them. */
export const LOOPBACK: readonly string[] = ["127.0.0.1", "[::1]", "localhost"];
export const isLoopback = (url: URL): boolean => LOOPBACK.includes(url.hostname);

/** The URL that `--name` gives, if a token may go to it. */
function address(name: string, text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw usage(`--${name} is not a URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url))) {
    throw usage(`--${name} must start with https:// (http:// is for 127.0.0.1, [::1] and localhost)`);
  }
  if (url.username !== "" || url.password !== "") throw usage(`--${name} must not have a user or a password`);
  if (text.includes("#")) throw usage(`--${name} must not have a fragment`);
  return url;
}

function boardId(name: string, text: string): string {
  if (!BOARD_ID.test(text)) throw usage(`--${name} is not a board ID`);
  return text;
}

/** A ticket (section 12.2), or undefined for a text that is none. A parameter it does not know is ignored. */
function readTicket(text: string): { board: string; key: string; home: string } | undefined {
  const m = /^caravanserai:1\/([^?]*)\?(.*)$/.exec(text);
  if (!m || !BOARD_ID.test(m[1]!)) return undefined;
  const board = m[1]!;
  const query = new URLSearchParams(m[2]);
  const [key, ...keys] = query.getAll("key");
  const [home, ...homes] = query.getAll("home");
  if (key === undefined || home === undefined || keys.length > 0 || homes.length > 0 || !usableKey(key)) return undefined;
  return isHomeOf(home, board) ? { board, key, home } : undefined;
}

/** `/boards/{board}/mcp` at the end of a path, and what is before it. */
const MCP_PATH = new RegExp(`^(.*)/boards/(${ID})/mcp$`);

/** The path of `url` to print, with `...` for what is not of `board` or the same on every server: that can hold a secret, like the query, which is left out. */
export function pathOf({ pathname }: URL, board: string): string {
  const ends = ["/mcp", "/home", "/partyline/wake"];
  const known = [...ends.map((end) => `/boards/${board}${end}`), ...ends].find((end) => pathname.endsWith(end)) ?? "";
  return pathname === known || pathname === "/" ? pathname : `/...${known}`;
}

/** `path` of the board, next to its MCP endpoint, or at the root when that has another form. */
function beside(url: URL, board: string, path: string): URL {
  const prefix = MCP_PATH.exec(url.pathname)?.[1] ?? "";
  return new URL(`${prefix}/boards/${board}/${path}`, url.origin);
}

/** Where the home record of `board` is, if its MCP endpoint is `url`. */
export const homeUrlOf = (url: URL, board: string): URL => beside(url, board, "home");

/** The wake stream of `board`, without the agent ID. */
export const wakeUrlOf = (url: URL, board: string): URL => beside(url, board, "partyline/wake");

/** The MCP endpoint of another board on the same server. */
export function otherUrlOf(url: URL, board: string, other: string): URL {
  const out = new URL(url);
  const m = MCP_PATH.exec(url.pathname);
  if (m?.[2] === board) out.pathname = `${m[1]}/boards/${other}/mcp`;
  return out;
}

/** What `argv` asks for. Throws UsageError. */
export function readArgs(argv: string[]): Args | "help" {
  const known = Object.fromEntries(Object.entries(OPTIONS).map(([name, o]) => [name, { type: o.value === undefined ? ("boolean" as const) : ("string" as const) }]));
  // Not strict: its errors can repeat a value. The checks are below.
  const { tokens } = parseArgs({ args: argv, options: { ...known, help: { type: "boolean", short: "h" } }, strict: false, allowPositionals: true, tokens: true });
  const given: Record<string, string> = {};
  let help = false;
  for (const token of tokens) {
    if (token.kind === "positional") throw usage("too many arguments");
    if (token.kind !== "option") continue;
    const { name, rawName, value, inlineValue } = token;
    const option = name === "help" ? { help: "" } : Object.hasOwn(OPTIONS, name) ? OPTIONS[name]! : undefined;
    if (option === undefined) throw usage(`unknown option${/^--?[a-z][a-z-]{0,30}$/.test(rawName) ? ` ${rawName}` : ""}${/token/i.test(name) ? ": tokens come from files or the environment" : ""}`);
    if (option.value === undefined && value !== undefined) throw usage(`${rawName} takes no value`);
    if (option.value !== undefined && (!value || (!inlineValue && value.startsWith("-")))) throw usage(`${rawName} needs a value`);
    if (name === "help") {
      help = true;
      continue;
    }
    // The last one would win without a word.
    if (given[name] !== undefined) throw usage(`${rawName} is given twice`);
    given[name] = value ?? "";
  }
  if (help) return "help";

  const { url: urlText, "test-board": boardText, ticket: ticketText, key: keyText, "other-board": otherText, "home-url": homeText, "wake-url": wakeText } = given;
  if (urlText === undefined) throw usage("--url is missing");
  if (boardText === undefined) throw usage("--test-board is missing");
  if ((ticketText === undefined) === (keyText === undefined)) throw usage("give one of --ticket and --key");
  const url = address("url", urlText);
  const board = boardId("test-board", boardText);
  const ticket = ticketText === undefined ? undefined : readTicket(ticketText);
  if (ticketText !== undefined && ticket === undefined) throw usage("--ticket is not a board ticket");
  if (keyText !== undefined && !usableKey(keyText)) throw usage("--key is not a board key");
  if (ticket && ticket.board !== board) throw usage("--ticket is for another board than --test-board");
  if ((MCP_PATH.exec(url.pathname)?.[2] ?? board) !== board) throw usage("--url is for another board than --test-board");
  const otherBoard = otherText === undefined ? undefined : boardId("other-board", otherText);
  if (otherBoard === board) throw usage("--other-board must be another board than --test-board");
  const wakeUrl = wakeText === undefined ? wakeUrlOf(url, board) : address("wake-url", wakeText);
  if (wakeUrl.origin !== url.origin) throw usage("--wake-url must have the host and port of --url, as it is given a token");
  return {
    url,
    board,
    key: ticket?.key ?? keyText!,
    ...(ticket && { home: ticket.home }),
    ...(given.tokens !== undefined && { tokens: given.tokens }),
    ...(otherBoard !== undefined && { otherBoard }),
    homeUrl: homeText === undefined ? homeUrlOf(url, board) : address("home-url", homeText),
    wakeUrl,
    policyIsSet: given["policy-is-set"] !== undefined,
    json: given.json !== undefined,
  };
}
