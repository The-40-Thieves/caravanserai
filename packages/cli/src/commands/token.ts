// caravanserai token: replace the token of an agent, or take it away.
//
// A rotation writes the new token beside the file of the old one, then the
// list, and then moves the file to its place. So a token that works is always
// in a file, wherever a kill cuts this short:
//
//   before the list     the old token works, in its file. The new file holds
//                       one that works nowhere: <file>.new, or <file> itself
//                       when there was none
//   before the move     the new token works, and is in <file>.new
//
// The next run names either file, also when a kill has left it empty. It does
// not name what a kill leaves while the list is being made:
// tokens.json.<random ID>.new. That holds no token, and does not get in the way.
//
// A revoke changes the list alone, in one step: killed before it, nothing has
// changed. Killed after it, only the output is missing, and the next run finds
// no token and says what a server that runs still takes.

import { dirname } from "node:path";
import { hashToken, type StaticToken } from "@caravanserai/standalone";
import { type Command, usage } from "../args";
import { changeTokens, editing, renameOver, serverNote, serverState, syncDir, unseenNote } from "../edit";
import { CliError, commandLine, errorCode, reason, result, say } from "../output";
import { readTokens, type SetupPaths } from "../setup";
import { idOf, newToken, removeToken, tokenFile, type TokenFile, tokenIn, writeToken } from "../token-file";
import { endedOf, works } from "./agent";
import { agentGiven, duration, endOf, setupGiven } from "./values";

const ids = (entries: readonly StaticToken[]): string => entries.map(({ sha256 }) => idOf(sha256)).join(", ");

/** The `--id` given to `command`. */
function idGiven(id: string | undefined, command: Command): string | undefined {
  if (id !== undefined && !/^[0-9a-f]{8,64}$/.test(id)) throw usage('--id must be an ID that "agent list" shows', command);
  return id;
}

/** The entries of `agent`: all of them, or the one that `id` is the start of. Throws when there is none, with `more` on a line of its own. */
function entriesOf(paths: SetupPaths, tokens: readonly StaticToken[], agent: string, id: string | undefined, more: () => string | undefined = () => undefined): StaticToken[] {
  const none = (line: string) => new CliError([line, more()].filter((one) => one !== undefined));
  const all = tokens.filter((entry) => entry.agent === agent);
  // Neither the agent nor the ID is repeated: a token may have been given there.
  if (all.length === 0) throw none(`that agent has no token in ${paths.tokens}`);
  if (id === undefined) return all;
  const found = all.filter(({ sha256 }) => sha256.startsWith(id));
  if (found.length === 0) throw none(`${agent} has no token with that ID. It has: ${ids(all)}`);
  if (found.length > 1) throw new CliError(`${agent} has ${found.length} tokens whose ID starts so. Give more digits of the sha256 in ${paths.tokens}`);
  return found;
}

/** The entry that a rotation replaces. */
function entryToReplace(paths: SetupPaths, tokens: readonly StaticToken[], agent: string, id: string | undefined): StaticToken {
  const working = entriesOf(paths, tokens, agent, id).filter(works);
  const [entry] = working;
  if (!entry) throw new CliError(`${agent} has no ${id === undefined ? "token" : "token with that ID"} that still works. To give it one, run: ${commandLine("agent add", [agent, paths.root])}`);
  if (working.length > 1) throw new CliError(`${agent} has ${working.length} tokens that work: ${ids(working)}. Say which one to replace with --id`);
  return entry;
}

/** Throw if something is at `next`, such as what a rotation of `agent` that was cut short left there. */
async function refuseLeft(paths: SetupPaths, tokens: readonly StaticToken[], agent: string, file: TokenFile, next: TokenFile): Promise<void> {
  const left = tokenIn(next);
  if (left === undefined) return;
  const sha256 = await hashToken(left.token);
  const entry = tokens.find((one) => one.sha256 === sha256);
  if (entry && works(entry)) {
    // A rotation takes the old token out of the list or gives it an end. While
    // the one in the file works without one, none was cut short: someone chose
    // that name, and a move would overwrite the token in the file.
    const held = tokenIn(file);
    const inPlace = held && (await hashToken(held.token));
    if (entry.agent !== agent || tokens.some((one) => one.sha256 === inPlace && works(one) && one.expires_at === undefined)) {
      throw new CliError(`${next.name} holds the token ${idOf(sha256)} of ${entry.agent}, which works, and is left as it is. A rotation needs that name for its new file, so move this one elsewhere first, and tell the programs that read it`);
    }
    throw new CliError(`${next.name} is left from a rotation that was cut short. It holds the token ${idOf(sha256)} of ${entry.agent}, which is in ${paths.tokens}. Move it to ${file.name}`);
  }
  // Two setups can have an agent of one name, and its token in the same place.
  throw new CliError(`${next.name} exists, and holds no token that works in ${paths.root}. If it is of no use to another board, remove it, then run this again`);
}

export const tokenRotate: Command = {
  name: "token rotate",
  takes: "<agent> [dir]",
  least: 1,
  most: 2,
  summary: "Replace the token of an agent",
  about: `Prints the path of the file with the new token. It takes the place of the old
one in the same file. "dir" is the current directory by default.

The old token ends at once. --keep-old lets both work for a while, for a token
that has to be carried to another machine. Leave it out if someone else may
have the old one.

A server that is running takes the old token, and refuses the new one, until it
is restarted. The exit code is 1 when the old token should be dead and a server
may still take it.`,
  options: {
    id: { value: "id", help: 'The ID of the token to replace, as "agent list" shows it. Needed when several work' },
    "keep-old": { value: "time", help: "How long the old token still works: a time such as 24h. Default: it ends at once" },
    "expires-in": { value: "time", help: "When the new token ends: a time such as 90d, 12h or 30m, or never. Needed when the old one has an end" },
    "token-file": { value: "path", help: "The file with the old token, or a new one. Default: ~/.config/caravanserai/<agent>.token" },
  },
  async run({ positionals, options }) {
    const agent = agentGiven(positionals[0], tokenRotate);
    const id = idGiven(options.id, tokenRotate);
    const keep = options["keep-old"] === undefined ? undefined : duration(options["keep-old"]);
    if (options["keep-old"] !== undefined && keep === undefined) throw usage("--keep-old must be a time such as 24h", tokenRotate);
    const end = endOf(options["expires-in"], tokenRotate);
    const paths = setupGiven(positionals[1]);

    await editing(paths, async () => {
      const tokens = readTokens(paths);
      // Before any file, whose name has the agent in it: a token may have been given there.
      entriesOf(paths, tokens.value, agent, undefined);
      const file = tokenFile(agent, options["token-file"]);
      const next: TokenFile = { ...file, path: `${file.path}.new`, name: options["token-file"] === undefined ? `${file.path}.new` : `${file.name}, with .new after its name,` };
      // Before the rest: what a kill has left also gets in the way of the checks below.
      await refuseLeft(paths, tokens.value, agent, file, next);
      const old = entryToReplace(paths, tokens.value, agent, id);
      if (old.expires_at !== undefined && options["expires-in"] === undefined) {
        // The same end would make this useless, and none is more than the person had allowed.
        throw new CliError(`the token ${idOf(old.sha256)} has an end, so say when the new one ends with --expires-in`);
      }
      const held = tokenIn(file);
      if (held !== undefined && (await hashToken(held.token)) !== old.sha256) {
        throw new CliError(`${file.name} does not hold the token ${idOf(old.sha256)}, and is left as it is. If what it holds is of no use any more, remove it. If not, say where the new token goes with --token-file`);
      }
      // A new file of this user would lock that one out. It is not handed over
      // either: someone who can change the folder could have put the file there.
      if (held !== undefined && process.platform !== "win32" && held.uid !== process.geteuid?.()) {
        throw new CliError(`${file.name} belongs to another user, and is left as it is. Run this as that user, or name a new file with --token-file`);
      }

      const token = newToken();
      const sha256 = await hashToken(token);
      const at = held === undefined ? file : next;
      writeToken(at, token);
      const until = keep === undefined ? undefined : Math.min(Date.now() + keep, old.expires_at ?? Infinity);
      const changed = new Map<number, StaticToken | undefined>(endedOf(agent, tokens.value).map((i) => [i, undefined]));
      changed.set(tokens.value.indexOf(old), until === undefined ? undefined : { ...old, expires_at: until });
      try {
        changeTokens(tokens, changed, [{ agent, sha256, ...(old.boards && { boards: old.boards }), ...end }]);
      } catch (e) {
        removeToken(at);
        throw e;
      }
      // From here on the new token works, and this looks for a server before
      // it takes the old token out of the hands of whoever reads the file.
      const state = serverState(paths.boards);
      const failed: string[] = [];
      try {
        if (at !== file) renameOver(at.path, file.path);
        syncDir(dirname(file.path));
        result(file.path);
      } catch (e) {
        failed.push(`the new token is still in ${at.name} (${errorCode(e) ?? reason(e)}). Move it to ${file.name}`);
      }

      const ends = end.expires_at === undefined ? "" : `, until ${new Date(end.expires_at).toISOString()}`;
      say(`${agent} has a new token${ends}, with the ID ${idOf(sha256)}. It is only in its file`);
      const note = serverNote(state, paths.root, "it takes the old token and refuses the new one, and so every program that reads the file");
      if (until === undefined) say(`the old one, ${idOf(old.sha256)}, is out of tokens.json`);
      // A server that runs has read no end, so there is no time to name.
      else if (note === undefined) say(`the old one, ${idOf(old.sha256)}, works until ${new Date(until).toISOString()}. To end it now, run: ${commandLine("token revoke", [agent, paths.root], { id: idOf(old.sha256) })}`);
      else say(`the old one, ${idOf(old.sha256)}, has an end in tokens.json, which a server knows once it is restarted`);
      if (held === undefined) {
        const when = until !== undefined ? "when that one ends" : note !== undefined ? "once the server is restarted" : "now";
        say(`${file.name} was not there, so it is new. Programs that read the old token from another file are locked out ${when}, and need the new one`);
      }
      // With no advice on the mode: `caravanserai-stdio` refuses the file of its own user when others can open it.
      if (held !== undefined && process.platform !== "win32" && (held.mode & 0o077) !== 0) {
        say(`the old file was open to other users (mode ${(held.mode & 0o777).toString(8)}), and the new one is not. If one of them needs the token, such as a daemon that runs as another user, let that user read ${file.name} again`);
      }
      if (note !== undefined && until === undefined) failed.push(note);
      else say(note ?? unseenNote(paths.root));
      if (failed.length > 0) throw new CliError(failed);
    });
  },
};

export const tokenRevoke: Command = {
  name: "token revoke",
  takes: "<agent> [dir]",
  least: 1,
  most: 2,
  summary: "Take the tokens of an agent out of the list",
  about: `Removes every token of the agent, or the one with the ID. Its rows in board.json
stay, and so does the file with the token. "dir" is the current directory by
default.

A server that is running still takes the token until it is restarted. The exit
code is then 1, and also when there is no such token.`,
  options: {
    id: { value: "id", help: 'The ID of the only token to remove, as "agent list" shows it' },
  },
  async run({ positionals, options }) {
    const agent = agentGiven(positionals[0], tokenRevoke);
    const id = idGiven(options.id, tokenRevoke);
    const paths = setupGiven(positionals[1]);
    // Not the policy: a mistake in that never keeps a token from being revoked.
    await editing(paths, async () => {
      const tokens = readTokens(paths);
      const gone = entriesOf(paths, tokens.value, agent, id, () => serverNote(serverState(paths.boards), paths.root, "a token that was removed since it started still works"));
      changeTokens(tokens, new Map(gone.map((entry) => [tokens.value.indexOf(entry), undefined])), []);
      const note = serverNote(serverState(paths.boards), paths.root, "it still takes what you removed");
      say(`removed ${gone.length} ${gone.length === 1 ? "token" : "tokens"} of ${agent} from ${paths.tokens}: ${ids(gone)}`);
      say("if that file is open in an editor, load it again there before you save it. An old copy would bring back what is removed");
      if (note !== undefined) throw new CliError(note);
      say(unseenNote(paths.root));
    });
  },
};
