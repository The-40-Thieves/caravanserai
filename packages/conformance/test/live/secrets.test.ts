// Where the live run gets its tokens, and that it does not give them away
// (src/live/secrets.ts).

import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromFile, type NoToken } from "../../../cli/src/stdio/target";
import { readTokens, redactor, TokenError } from "../../src/live/secrets";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A directory of token files, private to this user. */
function files(tokens: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "caravanserai-live-"));
  made.push(dir);
  for (const [name, text] of Object.entries(tokens)) writeFileSync(join(dir, `${name}.token`), text, { mode: 0o600 });
  return dir;
}

const FOUR = { lead: "token-llll", worker: "token-wwww", reviewer: "token-rrrr", outsider: "token-oooo" };
const ENV = { CARAVANSERAI_LEAD_TOKEN: "token-env-l", CARAVANSERAI_WORKER_TOKEN: "token-env-w", CARAVANSERAI_REVIEWER_TOKEN: "token-env-r", CARAVANSERAI_OUTSIDER_TOKEN: "token-env-o" };

function refusal(dir: string | undefined, env: Record<string, string | undefined> = {}): string {
  try {
    readTokens(dir, env);
  } catch (e) {
    if (e instanceof TokenError) return e.message;
    throw e;
  }
  throw new Error("the tokens were taken");
}

test("four tokens are read from files or the environment, and three more if they are there", () => {
  expect(readTokens(files({ ...FOUR, lead: "  token-llll\r\n" }), {})).toEqual(FOUR);
  expect(readTokens(files({ ...FOUR, restricted: "token-xx", "bad-subject": "token-yy", failing: "token-zz" }), {})).toEqual({ ...FOUR, restricted: "token-xx", badSubject: "token-yy", failing: "token-zz" });
  expect(readTokens(undefined, ENV)).toEqual({ lead: "token-env-l", worker: "token-env-w", reviewer: "token-env-r", outsider: "token-env-o" });
  expect(readTokens(undefined, { ...ENV, CARAVANSERAI_BAD_SUBJECT_TOKEN: "token-yy" })).toMatchObject({ badSubject: "token-yy" });
});

test("with --tokens the environment is not read", () => {
  const { outsider: _, ...three } = FOUR;
  expect(refusal(files(three), ENV)).toContain("outsider.token");
  expect(readTokens(files(FOUR), { ...ENV, CARAVANSERAI_FAILING_TOKEN: "z" })).toEqual(FOUR);
});

test("a token that is missing, empty, two tokens or not a token is refused by its name, not its text", () => {
  for (const [text, why] of [["", "is empty"], [" \n", "is empty"], ["S3CRET two", "more than one token"], ["S3CR\u0000E\u0000T", "UTF-16"], ["S3CR\u0007ETS", "more than one token"], ["S3CRETS", "fewer than 8 characters"], ["S3CR\u00e9T", "characters that a token cannot have"]] as const) {
    const said = refusal(files({ ...FOUR, worker: text }));
    expect(said).toContain("worker.token");
    expect(said).toContain(why);
    expect(said).not.toContain("S3CR");
  }
  expect(refusal(undefined, { ...ENV, CARAVANSERAI_LEAD_TOKEN: undefined })).toContain("CARAVANSERAI_LEAD_TOKEN is not set");
  expect(refusal(undefined, { ...ENV, CARAVANSERAI_LEAD_TOKEN: "" })).toContain("CARAVANSERAI_LEAD_TOKEN is empty");
  // The path may be a token, given in its place by mistake.
  expect(refusal("S3CRET")).not.toContain("S3CRET");
  // One that need not be there must still be good when it is.
  expect(refusal(files({ ...FOUR, failing: "" }))).toContain("failing.token");
  // CI sets a variable for a secret that is not there to nothing.
  expect(readTokens(undefined, { ...ENV, CARAVANSERAI_FAILING_TOKEN: "" }).failing).toBeUndefined();
});

test("a token file is good or bad for the reasons that the bridge has", () => {
  const bridge = (text: string): string | undefined => {
    try {
      return fromFile(join(files({ lead: text }), "lead.token")).read();
    } catch (e) {
      return (e as NoToken).reason;
    }
  };
  const command = (text: string): string | undefined => {
    try {
      return readTokens(files({ ...FOUR, lead: text }), {}).lead;
    } catch (e) {
      return (e as TokenError).message.replace("lead.token ", "");
    }
  };
  for (const text of ["", " \r\n", "token-abcd", "\ufeff token-abcd\r\n", "token-abcd\ntoken-efgh", "token-ab\tcd", "token-ab\u0007cd", "token-ab\u00e9", "~!-token/+="]) expect([text, command(text)]).toEqual([text, bridge(text)]);
  // The command refuses two more.
  for (const [text, why] of [["short", /fewer than 8/], ["t\0o\0k\0e\0n\0", /UTF-16/]] as const) expect(command(text)).toMatch(why);
});

test("two roles with one token are refused", () => {
  const said = refusal(files({ ...FOUR, worker: FOUR.lead }));
  expect(said).toContain("lead.token and worker.token hold the same token");
  expect(said).not.toContain(FOUR.lead);
  expect(refusal(undefined, { ...ENV, CARAVANSERAI_RESTRICTED_TOKEN: "token-env-l" })).toContain("CARAVANSERAI_LEAD_TOKEN and CARAVANSERAI_RESTRICTED_TOKEN hold the same token");
});

test.skipIf(process.platform === "win32")("a token file that others can read is refused", () => {
  const dir = files(FOUR);
  chmodSync(join(dir, "worker.token"), 0o640);
  expect(refusal(dir)).toContain("worker.token is open to other users (mode 640)");
});

test("a token is taken out of a text in every form it is likely to have there", () => {
  const redact = redactor({ ...FOUR, lead: 'a"b\\c+/longer', worker: 'a"b\\c+/' });
  const lead = 'a"b\\c+/longer';
  expect(redact(`x ${lead} y`)).toBe("x [token] y");
  // The longer one goes first, though the other is its beginning.
  expect(redact('a"b\\c+/ a"b\\c+/longer')).toBe("[token] [token]");
  expect(redact(JSON.stringify({ t: lead }))).toBe('{"t":"[token]"}');
  expect(redact(encodeURIComponent(lead))).toBe("[token]");
  expect(redact(Buffer.from(lead).toString("base64"))).not.toContain(Buffer.from(lead).toString("base64").replace(/=+$/, ""));
  expect(redact(Buffer.from(lead).toString("base64url"))).toBe("[token]");
  expect(redact(encodeURIComponent(lead).replace(/%../g, (byte) => byte.toLowerCase()))).toBe("[token]");
  // In a longer text it can begin anywhere.
  for (const before of ["", "u", "us", "usr", "user:"]) {
    for (const after of ["", ":", ":x", ":xy"]) {
      for (const form of ["base64", "base64url"] as const) expect([before, after, redact(Buffer.from(before + lead + after).toString(form))]).toEqual([before, after, expect.stringContaining("[token]")]);
    }
  }
  expect(redact("no token here")).toBe("no token here");
  // One with the two characters that the forms of base64 do not share, wherever it begins.
  const other = "ab>>>???>>>???cd";
  for (const before of ["", "u", "us"]) {
    const [plain, url] = (["base64", "base64url"] as const).map((form) => Buffer.from(before + other).toString(form));
    expect(plain).toMatch(/\+.*\/|\/.*\+/);
    expect(url).toMatch(/-.*_|_.*-/);
    for (const text of [plain!, url!]) expect(redactor({ ...FOUR, lead: other })(text)).toMatch(/^.{0,4}\[token\].{0,4}$/);
  }
});
