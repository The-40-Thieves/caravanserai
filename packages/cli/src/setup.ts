// The directory `init` makes and `serve` runs on:
//
//   server.json      what the server needs to know: { "url": "https://..." },
//                    or {} while the board has no public address
//   board.json       the policy file (loadConfig)
//   tokens.json      the token list, hashes only (loadTokens). The commands
//                    `agent` and `token` write it, and so may a person
//   boards/          the BoardHost directory: stores, keys and its lock, and
//                    edit.lock, held while a command changes the setup or a
//                    server starts on it (edit.ts). While `serve` runs, also
//                    in-force.json, what it has in force (in-force.ts)
//   init.unfinished  there from the start of init until it is done or undone
//
// Every file is read strictly, and what is wrong with one is a single line
// that starts with its path. A line about the token list quotes nothing from
// it: loadTokens sees to that.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse, PlainJsonError } from "@caravanserai/jcs";
import { loadConfig, loadTokens, type StandaloneConfig, type StaticToken } from "@caravanserai/standalone";
import { publicOrigin } from "./address";
import { CliError, commandLine, errorCode, reason } from "./output";

/** What server.json holds. */
export interface Settings {
  /** The public origin of the board, https. Absent until it is given one. */
  url?: string;
}

/** Where each part of a setup is. */
export function setupPaths(dir: string) {
  const root = resolve(dir);
  return {
    root,
    settings: join(root, "server.json"),
    policy: join(root, "board.json"),
    tokens: join(root, "tokens.json"),
    boards: join(root, "boards"),
    unfinished: join(root, "init.unfinished"),
  };
}

export type SetupPaths = ReturnType<typeof setupPaths>;

/** The parts of a setup that are in its directory. */
export function present(paths: SetupPaths): string[] {
  return [paths.boards, paths.policy, paths.tokens, paths.settings].filter((path) => existsSync(path));
}

/** Throw if an init did not get to its end here, with what to remove. The marker goes last, or the next init would not know. */
export function refuseUnfinished(paths: SetupPaths): void {
  if (!existsSync(paths.unfinished)) return;
  throw new CliError(
    `an init in ${paths.root} was cut short, or is still running. If none is running, remove what it left, then run init again: ${[...present(paths), paths.unfinished].join(", ")}`,
  );
}

/** Throw unless there is some part of a setup in its directory, and no init that did not finish. */
function requireParts(paths: SetupPaths): void {
  refuseUnfinished(paths);
  if (present(paths).length === 0) {
    try {
      readdirSync(paths.root);
    } catch (e) {
      // Another account's directory looks empty, but nobody can tell.
      const code = errorCode(e);
      if (code !== "ENOENT") throw new CliError(`${paths.root} cannot be read (${code ?? reason(e)})`);
    }
    throw new CliError(`there is no board in ${paths.root}. Make one with: ${commandLine("init", [paths.root])}`);
  }
}

function requireBoards(paths: SetupPaths): void {
  if (!existsSync(paths.boards)) throw new CliError(`${paths.boards} is missing`);
}

/** Throw unless there is a setup that init finished, with its boards. */
export function requireSetup(paths: SetupPaths): void {
  requireParts(paths);
  requireBoards(paths);
}

/** A file of the setup as it was read. */
export interface Read<T> {
  path: string;
  bytes: Uint8Array;
  text: string;
  /** What its strict loader made of the text. */
  value: T;
}

/** What to say of a file that `e` kept from being read. */
export function unreadable(path: string, e: unknown): CliError {
  const code = errorCode(e);
  return new CliError(code === "ENOENT" ? `${path} is missing` : `${path} cannot be read (${code ?? reason(e)})`);
}

/** The text of what was read from `path`. */
function textOf(path: string, bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new CliError(`${path}: not UTF-8 text`);
  }
  // Some Windows editors write one, and "not valid JSON" would not say why.
  if (text.startsWith("\ufeff")) throw new CliError(`${path}: starts with a byte order mark. Save it as UTF-8 without one`);
  return text;
}

/** Give the text of what was read from `path` to a strict loader, and say which file it was when that refuses it. */
export function loadBytes<T>(path: string, bytes: Uint8Array, loader: (text: string) => T): Read<T> {
  const text = textOf(path, bytes);
  try {
    return { path, bytes, text, value: loader(text) };
  } catch (e) {
    throw new CliError(`${path}: ${reason(e)}`);
  }
}

/** Read `path` with a strict loader. */
function load<T>(path: string, loader: (text: string) => T): Read<T> {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (e) {
    throw unreadable(path, e);
  }
  return loadBytes(path, bytes, loader);
}

/** Check the text of server.json. */
export function parseSettings(text: string): Settings {
  let value: unknown;
  try {
    value = parse(text);
  } catch (e) {
    if (!(e instanceof PlainJsonError)) throw e;
    throw new Error(e.reason === "duplicate_name" ? "a member name appears twice in one object" : "not valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("must be an object");
  for (const name of Object.keys(value)) if (name !== "url") throw new Error(`unknown member ${JSON.stringify(name)}`);
  const { url } = value as { url?: unknown };
  if (url === undefined) return {};
  if (typeof url !== "string") throw new Error("url must be a string");
  try {
    return { url: publicOrigin(url) };
  } catch (e) {
    throw new Error(`url ${reason(e)}`);
  }
}

const readSettings = (paths: SetupPaths): Read<Settings> => load(paths.settings, parseSettings);

/** Read and check server.json. */
export function loadSettings(paths: SetupPaths): Settings {
  return readSettings(paths).value;
}

/** Read and check board.json. */
export function readPolicy(paths: SetupPaths): Read<StandaloneConfig> {
  return load(paths.policy, loadConfig);
}

/** Read and check tokens.json. */
export function readTokens(paths: SetupPaths): Read<StaticToken[]> {
  return load(paths.tokens, loadTokens);
}

/** Everything a server needs from a setup. */
export interface Setup {
  paths: SetupPaths;
  settings: Settings;
  config: StandaloneConfig;
  tokens: StaticToken[];
  /** What the files held when they were read. */
  bytes: { tokens: Uint8Array; policy: Uint8Array; settings: Uint8Array };
}

/** Read and check every part of the setup in `dir`. Throws with a line for each bad one. */
export function loadSetup(dir: string): Setup {
  const paths = setupPaths(dir);
  requireParts(paths);
  const bad: string[] = [];
  const attempt = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      bad.push(...e.lines);
      return undefined;
    }
  };
  attempt(() => requireBoards(paths));
  const settings = attempt(() => readSettings(paths));
  const policy = attempt(() => readPolicy(paths));
  const tokens = attempt(() => readTokens(paths));
  if (bad.length > 0 || !settings || !policy || !tokens) throw new CliError(bad);
  return { paths, settings: settings.value, config: policy.value, tokens: tokens.value, bytes: { tokens: tokens.bytes, policy: policy.bytes, settings: settings.bytes } };
}
