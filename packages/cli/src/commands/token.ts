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
// changed. Killed after it, only the output is missing. The server takes the
// list all the same.

import { dirname } from "node:path";
import { hashToken, type StaticToken } from "@caravanserai/standalone";
import { type Command, usage } from "../args";
import { changeTokens, editing, renameOver, syncDir, unconfirmedNote, undoneNote, unseenNote } from "../edit";
import { askServer, outcomeOf } from "../in-force";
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

/** There is no such token in the list. */
class NotListed extends CliError {}

/** The entries of `agent`: all of them, or the one that `id` is the start of. Throws a NotListed when there is none. */
function entriesOf(paths: SetupPaths, tokens: readonly StaticToken[], agent: string, id: string | undefined): StaticToken[] {
  const all = tokens.filter((entry) => entry.agent === agent);
  // Neither the agent nor the ID is repeated: a token may have been given there.
  if (all.length === 0) throw new NotListed(`that agent has no token in ${paths.tokens}`);
  if (id === undefined) return all;
  const found = all.filter(({ sha256 }) => sha256.startsWith(id));
  if (found.length === 0) throw new NotListed(`${agent} has no token with that ID. It has: ${ids(all)}`);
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

A server that is running takes the new token by itself, and this waits up to 10
seconds until it says so. The exit code is 1 when the old token should be dead
and a server may still take it.`,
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

    const { asked, failed, file, isNew, old, sha256, until } = await editing(paths, async () => {
      const tokens = readTokens(paths);
      // Before any file, whose name has the agent in it: a token may have been given there.
      entriesOf(paths, tokens.value, agent, undefined);
      const file = tokenFile(agent, options["token-file"], paths.boards);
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
      // From here on the new token works, or does once a server has taken the
      // list. The file goes to its place before that is known: a program that
      // reads it again after a 401 finds the new token there.
      const asked = askServer(paths);
      const failed: string[] = [];
      try {
        if (at !== file) renameOver(at.path, file.path);
      } catch (e) {
        failed.push(`the new token is still in ${at.name} (${errorCode(e) ?? reason(e)}). Move it to ${file.name}`);
      }
      const inPlace = failed.length === 0;
      if (inPlace) {
        syncDir(dirname(file.path));
        result(file.path);
      }

      const ends = end.expires_at === undefined ? "" : `, until ${new Date(end.expires_at).toISOString()}`;
      say(`${agent} has a new token${ends}, with the ID ${idOf(sha256)}${inPlace ? ". It is only in its file" : ""}`);
      if (until === undefined) say(`the old one, ${idOf(old.sha256)}, is out of tokens.json`);
      // With no advice on the mode: `caravanserai-stdio` refuses the file of its own user when others can open it.
      if (held !== undefined && process.platform !== "win32" && (held.mode & 0o077) !== 0) {
        say(`the old file was open to other users (mode ${(held.mode & 0o777).toString(8)}), and the new one is not. If one of them needs the token, such as a daemon that runs as another user, let that user read ${file.name} again`);
      }
      return { asked, failed, file, isNew: held === undefined, old, sha256, until };
    });

    const outcome = await outcomeOf(paths, asked, (list) => {
      const before = list.find((entry) => entry.sha256 === old.sha256);
      // With no end, or another one, the old token would not work until the time that is named below.
      return list.some((entry) => entry.sha256 === sha256) && (until === undefined ? before === undefined : before?.expires_at === until);
    });
    if (typeof outcome === "object" && "undone" in outcome) throw new CliError([...failed, undoneNote(outcome.undone)]);
    const note = typeof outcome === "string" ? undefined : unconfirmedNote(outcome.unconfirmed, "it may take the old token and refuse the new one, and so every program that reads the file");
    if (outcome === "confirmed") say(`the server has confirmed it: the new token works${until === undefined ? ", and the old one is refused" : ""}`);
    if (until !== undefined) {
      // Until a server has confirmed the end, there is no time to name.
      if (note === undefined) say(`the old one, ${idOf(old.sha256)}, works until ${new Date(until).toISOString()}. To end it now, run: ${commandLine("token revoke", [agent, paths.root], { id: idOf(old.sha256) })}`);
      else say(`the old one, ${idOf(old.sha256)}, has an end in tokens.json, which the server may not know yet`);
    }
    if (isNew) {
      const when = until !== undefined ? "when that one ends" : note !== undefined ? "once the server takes the new list" : "now";
      say(`${file.name} was not there, so it is new. Programs that read the old token from another file are locked out ${when}, and need the new one`);
    }
    if (outcome === "unseen") say(unseenNote(paths.root));
    if (note !== undefined) {
      if (until === undefined) failed.push(note);
      else say(note);
    }
    if (failed.length > 0) throw new CliError(failed);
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

A server that is running refuses the token within about a second, and this
waits up to 10 seconds until it says so. The exit code is 1 when a server may
still take the token, and also when there is no such token.`,
  options: {
    id: { value: "id", help: 'The ID of the only token to remove, as "agent list" shows it' },
  },
  async run({ positionals, options }) {
    const agent = agentGiven(positionals[0], tokenRevoke);
    const id = idGiven(options.id, tokenRevoke);
    const paths = setupGiven(positionals[1]);
    // Not the policy: a mistake in that never keeps a token from being revoked.
    const { gone, asked } = await editing(paths, async () => {
      const tokens = readTokens(paths);
      let gone: StaticToken[];
      try {
        gone = entriesOf(paths, tokens.value, agent, id);
      } catch (e) {
        if (!(e instanceof NotListed)) throw e;
        // Whoever runs this again wants to know whether the token is dead.
        for (const line of e.lines) say(line);
        return { gone: [], asked: askServer(paths) };
      }
      changeTokens(tokens, new Map(gone.map((entry) => [tokens.value.indexOf(entry), undefined])), []);
      const asked = askServer(paths);
      say(`removed ${gone.length} ${gone.length === 1 ? "token" : "tokens"} of ${agent} from ${paths.tokens}: ${ids(gone)}`);
      say("if that file is open in an editor, load it again there before you save it. An old copy would bring back what is removed");
      return { gone, asked };
    });

    // With nothing removed, whether one that would have been has come back.
    const back = (entry: StaticToken) => (gone.length === 0 ? entry.agent === agent && entry.sha256.startsWith(id ?? "") : gone.some(({ sha256 }) => sha256 === entry.sha256));
    const outcome = await outcomeOf(paths, asked, (list) => !list.some(back));
    const undone = typeof outcome === "object" && "undone" in outcome;
    if (gone.length === 0) {
      if (undone) throw new CliError(`${outcome.undone} was changed since, and such a token is in it now. Run this again to remove it`);
      if (outcome === "confirmed") throw new CliError("the server has the list as it is now in force, so it refuses every token that is not in it");
      throw new CliError(typeof outcome === "string" ? [] : unconfirmedNote(outcome.unconfirmed, "it may take a token that was removed before"));
    }
    if (undone) throw new CliError(undoneNote(outcome.undone));
    if (outcome === "unseen") return say(unseenNote(paths.root));
    if (outcome !== "confirmed") throw new CliError(unconfirmedNote(outcome.unconfirmed, "it may still take what you removed"));
    say("the server has confirmed it: what you removed is refused from now on, and its wake streams are closed");
  },
};
