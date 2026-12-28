// caravanserai agent: let an agent in, and list who is let in.

import { type EdgeRule, hashToken, type StandaloneConfig, type StaticToken } from "@caravanserai/standalone";
import { locatorOf } from "../address";
import { type Command, usage } from "../args";
import { readPlaces } from "../boards";
import { type Client, CLIENTS, setVariable, STDIO } from "../clients";
import { addEdges, changeTokens, editing, unconfirmedNote, undoneNote } from "../edit";
import { askServer, outcomeOf } from "../in-force";
import { CliError, commandLine, paste, quote, result, say } from "../output";
import { checkPlace } from "../server";
import { loadSettings, readPolicy, readTokens, type SetupPaths } from "../setup";
import { idOf, isThere, newToken, removeToken, tokenFile, writeToken } from "../token-file";
import { DEFAULT_HOST, DEFAULT_PORT } from "./serve";
import { agentGiven, agentList, boardList, endOf, setupGiven } from "./values";

/** What an agent that works on cards sends. */
const CLAIM = ["send:card.claim", "send:card.heartbeat", "send:card.transition"];
const CREATE = ["send:card.create"];
const CARDS = new Map([["claim", CLAIM], ["create", CREATE], ["claim,create", [...CLAIM, ...CREATE]], ["create,claim", [...CLAIM, ...CREATE]], ["none", []]]);

/** Whether an entry of the token list has ended. */
export const ended = ({ expires_at }: StaticToken): boolean => expires_at !== undefined && Date.now() >= expires_at;

/** Whether the token of an entry is good on some board now. An empty `boards` is for none. */
export const works = (entry: StaticToken): boolean => !ended(entry) && entry.boards?.length !== 0;

/** The numbers of the entries of `agent` that have ended. They go when it gets a new one, or they would pile up. */
export const endedOf = (agent: string, tokens: readonly StaticToken[]): number[] => tokens.flatMap((entry, i) => (entry.agent === agent && ended(entry) ? [i] : []));

/**
 * The boards that a token is for: those `asked` for, or the only one. Throws
 * when one of them cannot take a token, or when nobody can tell which is the
 * only one. It also throws when one is not signed for `origin`, the address in
 * server.json: the client would send the token to whoever is there.
 */
function boardsFor(paths: SetupPaths, asked: string[] | undefined, origin: string | undefined): string[] {
  const { places, failed } = readPlaces(paths.boards);
  const unread = [...failed].filter(([board]) => asked === undefined || asked.includes(board));
  if (unread.length > 0) throw new CliError(unread.map(([board, why]) => `board ${board} cannot be read, so nothing was changed: ${why}`));
  if (places.length + failed.size === 0) throw new CliError(`there is no board in ${paths.boards}`);
  const live = places.filter(({ movedTo }) => movedTo === undefined);
  if (live.length + failed.size === 0) throw new CliError(`each board in ${paths.boards} has moved away: ${places.map(({ board }) => board).join(", ")}`);
  const ids = [...live.map(({ board }) => board), ...failed.keys()].join(", ");
  if (asked === undefined && live.length > 1) throw new CliError(`${paths.boards} has ${live.length} boards, so say which the token is for with --board: ${ids}`);
  const moved = places.filter(({ board, movedTo }) => movedTo !== undefined && asked?.includes(board)).map(({ board }) => board);
  if (moved.length > 0) throw new CliError(`--board names a board that has moved away: ${moved.join(", ")}`);
  const chosen = asked === undefined ? live : live.filter(({ board }) => asked.includes(board));
  if (asked !== undefined && chosen.length < asked.length) throw new CliError(`--board names a board that is not in ${paths.boards}. It has: ${ids}`);
  for (const place of chosen) {
    if (place.record?.home.startsWith("iroh:")) {
      throw new CliError(`board ${place.board} has an iroh: home, where agents have no token. Name their machine in the "peers" of board.json instead: https://docs.the40thieves.dev/caravanserai/standalone#peers`);
    }
  }
  // One that has signed no address needs a start of serve, which is refused when any board is signed for another address.
  const unsigned = chosen.find(({ record }) => !record);
  for (const place of unsigned ? live : chosen) checkPlace(paths, place, origin);
  // Only what a board has signed proves its address. A server that was started before the url was put in server.json is somewhere else.
  if (unsigned && origin !== undefined) {
    throw new CliError(`${paths.settings} has the url ${origin}, but board ${unsigned.board} is not signed for it yet, so nothing was changed. serve does that when it starts, and it is permanent. Start it, or restart it if it is running, and then run this again. If it cannot sign this board, it says why`);
  }
  return asked ?? chosen.map(({ board }) => board);
}

const same = (a: EdgeRule) => (b: EdgeRule) => a.subject === b.subject && a.action === b.action && a.resource === b.resource;
const names = (agent: string) => ({ subject, resource }: EdgeRule) => subject === agent || resource === agent;

/** Who may send `action` to the board: agent IDs, or `*`. */
const allowed = ({ edges }: StandaloneConfig, action: string): string[] => [
  ...new Set(edges.filter((row) => row.resource === "@board" && (row.action === action || row.action === "send:*")).map(({ subject }) => subject)),
];

/** What --client takes. */
const NAMES = CLIENTS.map(({ name }) => name).join(", ").replace(/, ([^,]*)$/, " or $1");

/** Where the page has every setup, and what changes in the setup of a second board. */
const CONNECT = "https://docs.the40thieves.dev/caravanserai/connect#set-up-the-client";
const TWO_BOARDS = "https://docs.the40thieves.dev/caravanserai/connect#two-boards-in-one-client";

/** Where `serve` listens unless it is told otherwise, and what to say of that address. Another program on this machine may have the port. */
const DEFAULT_ORIGIN = `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
const LOCAL = `the board has no public address, so this is for a client on this machine alone. ${DEFAULT_ORIGIN} is where serve listens by default. If serve says another port when it starts, or another loopback address such as [::1], put that in its place, or the client sends the token to whatever listens on this one. A client on another machine needs a board with a public https address`;

/**
 * Say how the agent's client connects: the whole setup of `client`, or where
 * to and how it gets the token. The token is in `tokenFile`, and not in here.
 * With no `origin`, the board is only at the address `serve` has by default,
 * which is on this machine. What the person may have to change in a setup is
 * said before it.
 */
function sayConnection(client: Client | undefined, [first, ...others]: readonly string[], tokenFile: string, origin: string | undefined): void {
  const urlOf = (board: string) => `${locatorOf(origin ?? DEFAULT_ORIGIN, board)}/mcp`;
  const url = urlOf(first!);
  const set = (variable: string) => setVariable(process.platform === "win32" ? "powershell" : "posix", variable, quote(tokenFile));
  const sayOthers = () => {
    for (const board of others) say(`the token is also for board ${board}. Give it an entry with a name of its own, and this URL: ${urlOf(board)}`);
  };
  if (!client) {
    say(`its client connects to ${url}. The setup of each client: ${CONNECT}`);
    if (origin === undefined) say(LOCAL);
    sayOthers();
    say(`if the client has another board already, give this entry another name than that one, and use another variable than BOARD_TOKEN: ${TWO_BOARDS}`);
    say(`most clients take the token from a variable. In the shell that starts the client, run: ${set("BOARD_TOKEN")}`);
    return;
  }
  if (origin === undefined) say(LOCAL);
  // Every setup has the same names in it. The word is also in the paths, which stay.
  const { variable } = client;
  const names = variable === undefined ? "the name of the entry, caravanserai" : `two names: that of the entry, caravanserai, and that of the variable, ${variable}, which is also in the command after it`;
  const harm = variable === undefined ? "With the same name, this entry can replace the other one" : "With the same names, this entry can replace the other one, or the other board can get this token";
  // The page says why.
  const ending = variable === "BOARD_AUTH" ? ". Do not end the new name of the variable in _TOKEN" : "";
  say(`if the client has another board already, in the setup below first change ${names}${ending}. ${harm}: ${TWO_BOARDS}`);
  // Codex has a command, which writes the file itself.
  const there = client.name === "codex" ? "" : ". If the file is there already, add this to what it has";
  say(`the setup of ${client.title}. ${client.place[0]!.toUpperCase()}${client.place.slice(1)}${there}:`);
  paste(client.setup({ url, tokenFile, stdio: STDIO }));
  if (variable === undefined) say("it reads the token from its file. It needs Node 22.18 or newer (in version 23, from 23.6)");
  else {
    // That app is seldom started from a shell, and the command sets the variable in that shell alone.
    const where = client.name === "grok-build" ? "Set that to the token where the app gets its environment. Only if you start the app from a shell, run this there first" : "In the shell that starts it, run";
    say(`it takes the token from ${variable}. ${where}:`);
    paste(set(variable));
  }
  sayOthers();
  say(`more: ${CONNECT}`);
}

export const agentAdd: Command = {
  name: "agent add",
  takes: "<agent> [dir]",
  least: 1,
  most: 2,
  summary: "Let an agent in: make its token, and its rows in the policy",
  about: `Prints the path of a new file with the agent's token. On this system only you
can open it, and on Windows also administrators and the system itself.
tokens.json gets the token's hash. "dir" is the current directory by default.

An agent that board.json does not name yet gets the rows to claim cards and to
finish or release those it holds. The same rows let it cancel or reject a card
that it owns, and approve or send back one that it reviews. It can read the
title and body of every card it may claim. If it has a shell or write tools,
let only agents you run create cards or send it an assign.

It also says how the agent's client connects, on stderr and without the token.

A server that is running takes the change by itself, within about a second.`,
  options: {
    cards: { value: "claim,create", help: 'What it may do with cards: claim, create, both with a comma between, or none. Default: "claim" for an agent that board.json does not name yet' },
    "assign-from": { value: "agents", help: "The agents that may send it an assign, with commas between" },
    "assign-to": { value: "agents", help: "The agents it may send an assign to, with commas between" },
    board: { value: "boards", help: "The boards the token is for, with commas between. Needed when there are several" },
    "expires-in": { value: "time", help: "When the token ends: a time such as 90d, 12h or 30m, or never. Default: never" },
    "token-file": { value: "path", help: "The new file for the token. Default: ~/.config/caravanserai/<agent>.token" },
    client: { value: "name", help: `Also print the setup of the agent's client, ready to paste: ${NAMES}` },
  },
  async run({ positionals, options }) {
    const agent = agentGiven(positionals[0], agentAdd);
    // Both are IDs, but whoever writes one alone has left the agent out.
    if (positionals[1] === undefined && /^[./]/.test(agent)) throw usage("the first argument reads as a path, not as an agent ID. If it is an ID, give the directory after it", agentAdd);
    const cards = options.cards === undefined ? undefined : CARDS.get(options.cards);
    if (options.cards !== undefined && !cards) throw usage("--cards must be claim, create, claim,create or none", agentAdd);
    const assign = (option: "assign-from" | "assign-to"): string[] => {
      const text = options[option];
      const agents = text === undefined ? [] : agentList(text);
      if (!agents) throw usage(`--${option} must be agent IDs with commas between`, agentAdd);
      return agents;
    };
    const [from, to] = [assign("assign-from"), assign("assign-to")];
    const asked = options.board === undefined ? undefined : boardList(options.board);
    if (options.board !== undefined && !asked) throw usage("--board must be board IDs with commas between", agentAdd);
    const end = endOf(options["expires-in"], agentAdd);
    const client = CLIENTS.find(({ name }) => name === options.client);
    if (options.client !== undefined && !client) throw usage(`--client must be ${NAMES}`, agentAdd);
    const paths = setupGiven(positionals[1]);

    const { sha256, server, rows, boards, path, origin } = await editing(paths, async () => {
      // All that can be refused is refused before the first write.
      const policy = readPolicy(paths);
      const tokens = readTokens(paths);
      const { url: origin } = loadSettings(paths);
      const boards = boardsFor(paths, asked, origin);
      const working = tokens.value.filter((entry) => entry.agent === agent && works(entry));
      const covers = (entry: StaticToken, board: string) => entry.boards === undefined || entry.boards.includes(board);
      const covering = working.find((entry) => boards.some((board) => covers(entry, board)));
      if (covering) {
        const open = boards.filter((board) => !working.some((entry) => covers(entry, board)));
        if (open.length > 0) {
          const taken = boards.filter((board) => !open.includes(board));
          throw new CliError(`${agent} already has a token for board ${taken.join(", ")}, and no token gets more boards later. For a second token, run this again with --board ${open.join(",")} and a file of its own, which --token-file names`);
        }
        const which = working.length > 1 ? { id: idOf(covering.sha256) } : undefined;
        throw new CliError(`${agent} already has a token for ${covering.boards === undefined ? "every board" : `board ${covering.boards.join(", ")}`}. If the file with that token is not in the default place, name it with --token-file. To replace the token, run: ${commandLine("token rotate", [agent, paths.root], which)}`);
      }
      const { edges } = policy.value;
      const wanted = [
        ...(cards ?? (edges.some(names(agent)) ? [] : CLAIM)).map((action) => ({ subject: agent, action, resource: "@board" })),
        ...from.map((subject) => ({ subject, action: "send:assign", resource: agent })),
        ...to.map((resource) => ({ subject: agent, action: "send:assign", resource })),
      ];
      const rows = wanted.filter((row, i) => !edges.some(same(row)) && wanted.findIndex(same(row)) === i);
      const file = tokenFile(agent, options["token-file"], paths.boards);
      if (isThere(file)) {
        throw new CliError(`${file.name} already exists, and is left as it is. A second token of an agent needs a file of its own: say where with --token-file. If the token in this one is of no use any more, remove the file`);
      }

      // The file first. Killed before the last step, this leaves a token that
      // works nowhere, and rows that are of use only to another token of the agent.
      const token = newToken();
      const sha256 = await hashToken(token);
      writeToken(file, token);
      let added = false;
      try {
        if (rows.length > 0) addEdges(policy, rows);
        added = rows.length > 0;
        changeTokens(tokens, new Map(endedOf(agent, tokens.value).map((i) => [i, undefined])), [{ agent, sha256, boards, ...end }]);
      } catch (e) {
        removeToken(file);
        if (added && e instanceof CliError) {
          const count = working.length > 0 ? `${agent} has a token that works, so they count for that one already. Take them out if they should not` : `${agent} can do nothing with them until it has a token`;
          throw new CliError([...e.lines, `the new rows are in board.json already. ${count}`]);
        }
        throw e;
      }
      const server = askServer(paths);

      result(file.path);
      const until = end.expires_at === undefined ? "" : `, until ${new Date(end.expires_at).toISOString()}`;
      say(`${agent} has a token for board ${boards.join(", ")}${until}, with the ID ${idOf(sha256)}. It is only in the file above`);
      if (rows.length > 0) say(`added to board.json: ${rows.map(({ subject, action, resource }) => `${subject} ${action} ${resource}`).join(", ")}`);
      const now = { ...policy.value, edges: [...edges, ...rows] };
      const claimers = allowed(now, "send:card.claim");
      if (claimers.includes(agent) || claimers.includes("*")) {
        const creators = allowed(now, "send:card.create");
        const who = creators.includes("*") ? "every agent" : creators.join(", ") || "none yet";
        say(`${agent} can read every card it may claim. Agents that may create cards: ${who}. If ${agent} has a shell or write tools, let only agents you run create cards`);
      }
      for (const [option, agents] of [["--assign-from", from], ["--assign-to", to]] as const) {
        const known = (one: string) => one === agent || tokens.value.some((entry) => entry.agent === one) || edges.some(names(one));
        if (!agents.every(known)) say(`an agent that ${option} names has no token and no other row. Check its ID in board.json`);
      }
      return { sha256, server, rows, boards, path: file.path, origin };
    });

    const outcome = await outcomeOf(paths, server, (list) => list.some((entry) => entry.sha256 === sha256), rows.length === 0 ? undefined : (edges) => rows.every((row) => edges.some(same(row))));
    if (outcome === "confirmed") say(`the server has confirmed it: ${agent} can connect now`);
    else if (outcome !== "unseen") {
      if ("undone" in outcome) throw new CliError(undoneNote(outcome.undone, outcome.undone === paths.policy ? `${agent} has its token, and lacks a row that is listed above. Put it back in the file` : undefined));
      say(unconfirmedNote(outcome.unconfirmed, "it may refuse this token"));
    }
    sayConnection(client, boards, path, origin);
  },
};

export const agentListed: Command = {
  name: "agent list",
  takes: "[dir]",
  most: 1,
  summary: "Print the agents that have a token or a row in the policy",
  about: `Prints one line for each token: the agent, the token's ID, the boards it is for
(* for all, - for none) and when it ends, with tabs between. An agent that only
the rows of board.json name has "-" in all three. "dir" is the current directory
by default.

It shows the files. A server that is running takes a change by itself, unless
the file has a mistake: then it goes on with the version before, and its log
says so.`,
  options: {},
  async run({ positionals }) {
    const paths = setupGiven(positionals[0]);
    const tokens = readTokens(paths).value;
    for (const entry of tokens) {
      const end = entry.expires_at === undefined ? "never" : ended(entry) ? "expired" : new Date(entry.expires_at).toISOString();
      result([entry.agent, idOf(entry.sha256), entry.boards === undefined ? "*" : entry.boards.join(",") || "-", end].join("\t"));
    }
    // After the tokens: a mistake in the policy does not hide them.
    const named = new Set(readPolicy(paths).value.edges.flatMap(({ subject, resource }) => [subject, resource]));
    for (const agent of named) {
      if (agent !== "*" && agent !== "@board" && !tokens.some((entry) => entry.agent === agent)) result([agent, "-", "-", "-"].join("\t"));
    }
    if (tokens.length === 0) say(`nobody has a token yet. To let an agent in, run: ${commandLine("agent add", ["<agent>", paths.root])}`);
  },
};
