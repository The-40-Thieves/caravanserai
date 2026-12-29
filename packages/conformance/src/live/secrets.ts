// The tokens of the live run: from the files of one directory, or from the
// environment, never from an argument, which other programs can see. The
// rules for a file are those of the bridge (packages/cli/src/stdio/target.ts).
// No error repeats a token.

import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Tokens {
  lead: string;
  worker: string;
  reviewer: string;
  outsider: string;
  /** Good on the test board and on no other. */
  restricted?: string;
  /** Its subject is not a valid agent ID. */
  badSubject?: string;
  /** Its check fails without a decision. */
  failing?: string;
}

/** The fewest characters of a token. A shorter one could not be told from other text in a report, and would be easy to guess. */
const SHORTEST = 8;

/** A token that cannot be used. The message names where it should come from. */
export class TokenError extends Error {}

/** The name of each token: in the environment, and of its file. */
const NAMES: readonly { role: keyof Tokens; env: string; file: string; optional?: true }[] = [
  { role: "lead", env: "CARAVANSERAI_LEAD_TOKEN", file: "lead.token" },
  { role: "worker", env: "CARAVANSERAI_WORKER_TOKEN", file: "worker.token" },
  { role: "reviewer", env: "CARAVANSERAI_REVIEWER_TOKEN", file: "reviewer.token" },
  { role: "outsider", env: "CARAVANSERAI_OUTSIDER_TOKEN", file: "outsider.token" },
  { role: "restricted", env: "CARAVANSERAI_RESTRICTED_TOKEN", file: "restricted.token", optional: true },
  { role: "badSubject", env: "CARAVANSERAI_BAD_SUBJECT_TOKEN", file: "bad-subject.token", optional: true },
  { role: "failing", env: "CARAVANSERAI_FAILING_TOKEN", file: "failing.token", optional: true },
];

function checked(raw: string, source: string): string {
  const token = raw.trim();
  if (token === "") throw new TokenError(`${source} is empty`);
  if (raw.includes("\0")) throw new TokenError(`${source} is not plain text. Is it UTF-16? Save it as UTF-8`);
  if (/[\s\p{Cc}]/u.test(token)) throw new TokenError(`${source} holds more than one token`);
  if (!/^[!-~]+$/.test(token)) throw new TokenError(`${source} holds characters that a token cannot have`);
  if (token.length < SHORTEST) throw new TokenError(`${source} holds fewer than ${SHORTEST} characters, which is no good token`);
  return token;
}

/** The text of a token file, or undefined when there is none. */
function fromFile(dir: string, name: string): string | undefined {
  let text: string;
  let mode: number;
  try {
    const file = openSync(join(dir, name), "r");
    try {
      mode = fstatSync(file).mode & 0o777;
      text = readFileSync(file, "utf8");
    } finally {
      closeSync(file);
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "no reason given";
    if (code === "ENOENT") return undefined;
    // Not the path: it may be a token, given in its place by mistake.
    throw new TokenError(`${name} in the directory that --tokens names cannot be read (${code})`);
  }
  // On Windows the permissions of its folder decide.
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    throw new TokenError(`${name} is open to other users (mode ${mode.toString(8)}), so make it private: chmod 600`);
  }
  return text;
}

/** The tokens in the files of `dir`, or without one those in `env`. The two are never mixed. */
export function readTokens(dir: string | undefined, env: Record<string, string | undefined>): Tokens {
  const out: Partial<Tokens> = {};
  const seen = new Map<string, string>();
  for (const { role, env: variable, file, optional } of NAMES) {
    const source = dir === undefined ? variable : file;
    const value = dir === undefined ? env[variable] : fromFile(dir, file);
    // CI sets a variable for a secret that is not there to nothing.
    const raw = dir === undefined && optional && value === "" ? undefined : value;
    if (raw === undefined) {
      if (optional) continue;
      throw new TokenError(dir === undefined ? `${variable} is not set. Give the tokens there, or name a directory with --tokens` : `${file} is not in the directory that --tokens names`);
    }
    const token = checked(raw, source);
    const twin = seen.get(token);
    if (twin !== undefined) throw new TokenError(`${twin} and ${source} hold the same token`);
    seen.set(token, source);
    out[role] = token;
  }
  return out as Tokens;
}

/** A function that puts `[token]` in place of every token in a text, in the forms a server may give one back. */
export function redactor(tokens: Tokens): (text: string) => string {
  const forms = new Set<string>();
  for (const token of Object.values(tokens) as string[]) {
    const percent = encodeURIComponent(token);
    for (const form of [token, JSON.stringify(token).slice(1, -1), percent, percent.replace(/%../g, (byte) => byte.toLowerCase())]) forms.add(form);
    // Inside a longer text that is encoded it can begin at any of three places, and the characters at its two ends depend on what is beside it.
    for (const before of [0, 1, 2]) {
      const whole = Buffer.from("\0".repeat(before) + token).toString("base64").replace(/={1,2}$/, "").slice(before && before + 1);
      const inner = (before + token.length) % 3 === 0 ? whole : whole.slice(0, -1);
      for (const form of before === 0 ? [whole, inner] : [inner]) forms.add(form).add(form.replaceAll("+", "-").replaceAll("/", "_"));
    }
  }
  // The longest first: a token can be the beginning of another.
  const sorted = [...forms].sort((a, b) => b.length - a.length);
  return (text) => sorted.reduce((out, form) => out.replaceAll(form, "[token]"), text);
}
