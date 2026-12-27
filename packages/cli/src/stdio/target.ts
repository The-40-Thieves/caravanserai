// Where the bridge sends its calls, and the token it sends with them. The
// rules are the daemon's (crates/daemon/src/config.rs), and no error repeats a
// URL or a token.

import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";

/** The hosts of this machine that http:// may go to, as a URL parser writes them. */
const LOOPBACK = ["127.0.0.1", "[::1]", "localhost"];

export const isLoopback = (url: URL): boolean => LOOPBACK.includes(url.hostname);

/** The board's MCP URL. Throws with the reason for one that a token must not go to. */
export function boardUrl(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("is not a URL");
  }
  if (url.username !== "" || url.password !== "") throw new Error("must not carry credentials. Use --token-file or --token-env");
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("must start with https:// (or http:// on a loopback host)");
  if (url.protocol === "http:" && !isLoopback(url)) {
    throw new Error("must start with https://: http:// is for a loopback host (127.0.0.1, [::1] or localhost), as a token must not cross the network in plain text");
  }
  return url;
}

export interface TokenSource {
  /** How to give the bridge another token. For the client, whose transcript need not have the path. */
  remedy: string;
  /** Read the token now. Throws NoToken, which names the source, never the value. */
  read(): string;
  /** Read it again if it can have changed since the start. */
  again(): string | undefined;
}

/** A source that has no token to use. */
export class NoToken extends Error {
  /** What is wrong with the source, without its name: the client may be told. */
  readonly reason: string;

  constructor(source: string, reason: string, advice = "") {
    super(`${source} ${reason}${advice}`);
    this.reason = reason;
  }
}

function checked(raw: string, source: string): string {
  const token = raw.trim();
  if (token === "") throw new NoToken(source, "is empty");
  if (/[\s\p{Cc}]/u.test(token)) throw new NoToken(source, "holds more than one token");
  if (!/^[!-~]+$/.test(token)) throw new NoToken(source, "holds characters that a token cannot have");
  return token;
}

/** The token in the file at `path`. */
export function fromFile(path: string): TokenSource {
  const read = () => {
    const source = `token file ${path}`;
    let text: string;
    let mode: number;
    try {
      const file = openSync(path, "r");
      try {
        mode = fstatSync(file).mode & 0o777;
        text = readFileSync(file, "utf8");
      } finally {
        closeSync(file);
      }
    } catch (e) {
      // The path may be a token, given in its place by mistake.
      throw new NoToken("the file that --token-file names", `cannot be read (${(e as NodeJS.ErrnoException).code ?? "no reason given"})`);
    }
    // On Windows the permissions of its folder decide.
    if (process.platform !== "win32" && (mode & 0o077) !== 0) {
      throw new NoToken(source, `is open to other users (mode ${mode.toString(8)})`, `, so make it private: chmod 600 ${path}`);
    }
    return checked(text, source);
  };
  return { remedy: "Put a good one in the token file, which is read again when the board refuses a call", read, again: read };
}

/** The token in the environment variable `name`. */
export function fromEnv(name: string): TokenSource {
  // Another name may be a token, given as the name by mistake.
  const source = /^[A-Z_][A-Z0-9_]*$/.test(name) ? `environment variable ${name}` : "the environment variable that --token-env names";
  return {
    remedy: `Set ${source} to a good one where the client starts, and restart the client`,
    read() {
      const value = process.env[name];
      if (value === undefined) throw new NoToken(source, "is not set");
      return checked(value, source);
    },
    // A program that is running sees no new value.
    again: () => undefined,
  };
}
