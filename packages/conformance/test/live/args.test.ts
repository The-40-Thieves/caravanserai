// The command line of the live run (src/live/args.ts).

import { expect, test } from "bun:test";
import { type Args, HELP, homeUrlOf, OPTIONS, otherUrlOf, pathOf, readArgs, UsageError, wakeUrlOf } from "../../src/live/args";

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const OTHER = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
/** The base point of the curve. */
const KEY = `ed25519:WGZm${"ZmZm".repeat(9)}ZmY`;
const HOME = `https://board.example/boards/${BOARD}`;
const URL_ = `${HOME}/mcp`;
const TICKET = `caravanserai:1/${BOARD}?key=${encodeURIComponent(KEY)}&home=${encodeURIComponent(HOME)}`;

const good = ["--url", URL_, "--test-board", BOARD, "--ticket", TICKET];
const withKey = ["--url", URL_, "--test-board", BOARD, "--key", KEY];

/** What the command says of `argv`. */
function refusal(argv: string[]): string {
  try {
    readArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) return e.message;
    throw e;
  }
  throw new Error("the arguments were taken");
}
const read = (argv: string[]) => readArgs(argv) as Args;
/** `argv` with the value of `option` replaced. */
const put = (argv: string[], option: string, value: string) => argv.map((a, i) => (argv[i - 1] === option ? value : a));

test("the options give a run its target", () => {
  expect(read(good)).toEqual({
    url: new URL(URL_),
    board: BOARD,
    key: KEY,
    home: HOME,
    homeUrl: new URL(`${HOME}/home`),
    wakeUrl: new URL(`${HOME}/partyline/wake`),
    policyIsSet: false,
    json: false,
  });
  const all = read([...withKey, "--tokens", "./cv", "--other-board", OTHER, "--policy-is-set", "--json", "--home-url", "https://elsewhere.example/h", "--wake-url", "https://board.example/w"]);
  expect(all).toMatchObject({ tokens: "./cv", otherBoard: OTHER, policyIsSet: true, json: true });
  expect(all.home).toBeUndefined();
  expect(all.homeUrl.href).toBe("https://elsewhere.example/h");
  expect(all.wakeUrl.href).toBe("https://board.example/w");
});

test("help wins over what is missing, and names every option", () => {
  expect(readArgs(["--help"])).toBe("help");
  expect(readArgs(["-h", "--json"])).toBe("help");
  for (const name of Object.keys(OPTIONS)) expect(HELP).toContain(`--${name}`);
  expect(HELP).toContain("Everything written to it stays for good");
});

test("every option is refused when given twice, empty or unknown, and no message has its value", () => {
  for (const [name, { value }] of Object.entries(OPTIONS)) {
    if (value === undefined) {
      expect(refusal([...good, `--${name}`, `--${name}`])).toContain(`--${name} is given twice`);
      expect(refusal([...good, `--${name}=S3CRET`])).toBe(refusal([...good, `--${name}=other`]));
      expect(refusal([...good, `--${name}=S3CRET`])).toContain(`--${name} takes no value`);
      continue;
    }
    expect(refusal([`--${name}`, "S3CRET", `--${name}`, "S3CRET"])).toContain(`--${name} is given twice`);
    for (const empty of [[`--${name}`], [`--${name}`, ""], [`--${name}=`], [`--${name}`, "--json"]]) expect(refusal(empty)).toContain(`--${name} needs a value`);
  }
  const wrong = [
    [...good, "--no-such=S3CRET"],
    [...good, "--S3CRET"],
    [...good, "-S3CRET"],
    [...good, "S3CRET"],
    [...good, "--tokens", "S3CRET", "--tokens", "S3CRET"],
    ...["--url", "--test-board", "--ticket"].map((option) => put(good, option, "S3CRET")),
    put(withKey, "--key", "S3CRET"),
    [...good, "--other-board", "S3CRET"],
    [...good, "--home-url", "S3CRET"],
    [...good, "--wake-url", "S3CRET"],
    [...good, "--wake-url", "https://S3CRET.example/"],
    put(good, "--ticket", `caravanserai:1/${BOARD}?key=S3CRET&home=${HOME}`),
    put(good, "--ticket", `caravanserai:1/${BOARD}?key=${KEY}&home=https://S3CRET`),
  ];
  for (const argv of wrong) expect(refusal(argv)).not.toContain("S3CRET");
});

test("what a run cannot do without is asked for by name", () => {
  expect(refusal([])).toContain("--url is missing");
  expect(refusal(["--url", URL_])).toContain("--test-board is missing");
});

test("an option that would take a token is refused", () => {
  for (const name of ["--token", "--lead-token", "--worker-token", "--token-file"]) {
    const said = refusal([...good, name, "S3CRET"]);
    expect(said).toContain(`unknown option ${name}`);
    expect(said).toContain("tokens come from files or the environment");
    expect(said).not.toContain("S3CRET");
  }
  expect(refusal([...good, "--no-such"])).not.toContain("tokens come from");
});

test("http is only for loopback", () => {
  for (const host of ["127.0.0.1:8787", "[::1]:8787", "localhost:8787"]) expect(read(put(good, "--url", `http://${host}/mcp`)).url.host).toBe(host);
  for (const url of ["http://board.example/mcp", "http://127.0.0.2/mcp", "http://localhost.example/mcp", "ftp://127.0.0.1/mcp", "ws://localhost/mcp"]) expect(refusal(put(good, "--url", url))).toContain("--url must start with https://");
  expect(refusal([...good, "--home-url", "http://board.example/home"])).toContain("--home-url must start with https://");
});

test("a URL with a password, a user or a fragment is refused", () => {
  for (const url of ["https://u:p@board.example/mcp", "https://u@board.example/mcp"]) expect(refusal(put(good, "--url", url))).toContain("--url must not have a user or a password");
  expect(refusal(put(good, "--url", `${URL_}#x`))).toContain("--url must not have a fragment");
  expect(refusal([...good, "--home-url", "https://u:p@board.example/home"])).toContain("--home-url must not have a user");
});

test("a board ID is a ULID", () => {
  for (const id of [BOARD.toLowerCase(), `8${BOARD.slice(1)}`, `${BOARD}0`, BOARD.replace("D", "U")]) {
    expect(refusal(put(withKey, "--test-board", id))).toContain("--test-board is not a board ID");
    expect(refusal([...good, "--other-board", id])).toContain("--other-board is not a board ID");
  }
});

test("the ticket and --test-board must name one board", () => {
  expect(refusal(put(put(good, "--test-board", OTHER), "--url", "https://board.example/mcp"))).toContain("--ticket is for another board than --test-board");
  expect(refusal(put(withKey, "--test-board", OTHER))).toContain("--url is for another board than --test-board");
  expect(refusal([...good, "--other-board", BOARD])).toContain("--other-board must be another board");
});

test("a ticket is read as section 12.2 says", () => {
  // A reader ignores a parameter it does not know.
  expect(read(put(good, "--ticket", `${TICKET}&more=1`))).toMatchObject({ key: KEY, home: HOME });
  expect(read(put(good, "--ticket", `caravanserai:1/${BOARD}?home=${HOME}&key=${KEY}`))).toMatchObject({ key: KEY, home: HOME });
  const iroh = `iroh:${KEY}`;
  expect(read(put(good, "--ticket", `caravanserai:1/${BOARD}?key=${KEY}&home=${iroh}`)).home).toBe(iroh);
  for (const bad of [TICKET.replace("caravanserai:1/", "caravanserai:2/"), `${TICKET}&key=${KEY}`, `caravanserai:1/${BOARD}?key=${KEY}`, `caravanserai:1/${BOARD}?key=${KEY}&home=https://board.example/boards/${OTHER}`, `caravanserai:1/${BOARD}?key=${KEY.slice(0, -1)}Z&home=${HOME}`]) {
    expect(refusal(put(good, "--ticket", bad))).toContain("--ticket is not a board ticket");
  }
  // No home record could name one of these.
  for (const host of ["board.example:0", "board.example:70000", "board:x", "[board]", "bo[ard"]) {
    expect(refusal(put(good, "--ticket", `caravanserai:1/${BOARD}?key=${KEY}&home=https://${host}/boards/${BOARD}`))).toContain("--ticket is not a board ticket");
  }
});

test("one of --ticket and --key", () => {
  expect(refusal([...good, "--key", KEY])).toContain("give one of --ticket and --key");
  expect(refusal(good.slice(0, 4))).toContain("give one of --ticket and --key");
});

test("home, wake and other URLs come from the MCP URL, with a prefix and without", () => {
  const at = (text: string) => [homeUrlOf(new URL(text), BOARD).href, wakeUrlOf(new URL(text), BOARD).href, otherUrlOf(new URL(text), BOARD, OTHER).href];
  expect(at(URL_)).toEqual([`${HOME}/home`, `${HOME}/partyline/wake`, `https://board.example/boards/${OTHER}/mcp`]);
  const prefix = "http://localhost:8787/a/b/boards/";
  expect(at(`${prefix}${BOARD}/mcp?k=1`)).toEqual([`${prefix}${BOARD}/home`, `${prefix}${BOARD}/partyline/wake`, `${prefix}${OTHER}/mcp?k=1`]);
  expect(at("https://board.example/api/mcp")).toEqual([`${HOME}/home`, `${HOME}/partyline/wake`, "https://board.example/api/mcp"]);
});

test("only the parts of a path that every server may have are shown, as the rest can hold a secret", () => {
  const shown = (path: string) => pathOf(new URL(path, "https://board.example"), BOARD);
  for (const path of ["/", "/mcp", ...["mcp", "home", "partyline/wake"].map((end) => `/boards/${BOARD}/${end}`)]) expect(shown(`${path}?k=S3CRET`)).toBe(path);
  expect(shown(`/s/S3CRET/boards/${BOARD}/mcp`)).toBe(`/.../boards/${BOARD}/mcp`);
  expect(shown("/S3CRET/mcp")).toBe("/.../mcp");
  // One in the form of a board ID too.
  expect(shown(`/boards/${OTHER}/home`)).toBe("/.../home");
  for (const path of ["/S3CRET", "/mcp/S3CRET", "/boards/S3CRET/", "/S3CRETmcp"]) expect(shown(path)).toBe("/...");
});

test("another origin is refused for the wake stream, which gets a token", () => {
  for (const url of ["https://other.example/w", "https://board.example:8443/w", "http://localhost/w"]) expect(refusal([...good, "--wake-url", url])).toContain("--wake-url must have the host and port of --url");
});
