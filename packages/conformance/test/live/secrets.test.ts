// Where the live run gets its tokens, and that it does not give them away
// (src/live/secrets.ts).

import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const FOUR = { lead: "tok-l", worker: "tok-w", reviewer: "tok-r", outsider: "tok-o" };
const ENV = { CARAVANSERAI_LEAD_TOKEN: "env-l", CARAVANSERAI_WORKER_TOKEN: "env-w", CARAVANSERAI_REVIEWER_TOKEN: "env-r", CARAVANSERAI_OUTSIDER_TOKEN: "env-o" };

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
  expect(readTokens(files({ ...FOUR, lead: "  tok-l\r\n" }), {})).toEqual(FOUR);
  expect(readTokens(files({ ...FOUR, restricted: "x", "bad-subject": "y", failing: "z" }), {})).toEqual({ ...FOUR, restricted: "x", badSubject: "y", failing: "z" });
  expect(readTokens(undefined, ENV)).toEqual({ lead: "env-l", worker: "env-w", reviewer: "env-r", outsider: "env-o" });
  expect(readTokens(undefined, { ...ENV, CARAVANSERAI_BAD_SUBJECT_TOKEN: "y" })).toMatchObject({ badSubject: "y" });
});

test("with --tokens the environment is not read", () => {
  const { outsider: _, ...three } = FOUR;
  expect(refusal(files(three), ENV)).toContain("outsider.token");
  expect(readTokens(files(FOUR), { ...ENV, CARAVANSERAI_FAILING_TOKEN: "z" })).toEqual(FOUR);
});

test("a token that is missing, empty, two tokens or not a token is refused by its name, not its text", () => {
  for (const [text, why] of [["", "is empty"], [" \n", "is empty"], ["S3CRET two", "more than one token"], ["S3CR\u0000ET", "more than one token"], ["S3CR\u00e9T", "characters that a token cannot have"]] as const) {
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
});

test("two roles with one token are refused", () => {
  const said = refusal(files({ ...FOUR, worker: FOUR.lead }));
  expect(said).toContain("lead.token and worker.token hold the same token");
  expect(said).not.toContain(FOUR.lead);
  expect(refusal(undefined, { ...ENV, CARAVANSERAI_RESTRICTED_TOKEN: "env-l" })).toContain("CARAVANSERAI_LEAD_TOKEN and CARAVANSERAI_RESTRICTED_TOKEN hold the same token");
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
  expect(redact("no token here")).toBe("no token here");
});
