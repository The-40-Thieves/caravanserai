// What single checks (src/live/checks) say when they cannot tell, and wrong
// servers beyond the one that faults.ts has for each of them.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { homeUrlOf } from "../../src/live/args";
import { expiry } from "../../src/live/checks/steps";
import { CHECKS, type CheckId, ITEMS } from "../../src/live/items";
import type { Report } from "../../src/live/report";
import { type RunOptions, runLive } from "../../src/live/run";
import { accepts, edits, GOOD, letsIn, misnames, refuses } from "./faults";
import { built, type Fault, IDS, type LiveHome, liveHome, TOKENS } from "./home";

// The usual 5 s are too few on a busy machine.
setDefaultTimeout(60_000);

const homes: LiveHome[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await home.close();
});
async function start(fault?: Partial<Fault>): Promise<LiveHome> {
  const home = await liveHome(fault);
  homes.push(home);
  return home;
}
const part = (report: Report, id: CheckId) => report.items[CHECKS[id].item - 1]!.checks.find((c) => c.id === id)!;
/** The result of one check against `home`. */
const check = async (home: LiveHome, id: CheckId, more?: Partial<RunOptions>) => part(await runLive(home.options({ only: [id], policyIsSet: true, ...more })), id);

test("every check has the item of its ID, a title of its own and a section", () => {
  for (const [id, { item, title, spec }] of Object.entries(CHECKS)) {
    expect(id).toMatch(new RegExp(`^${item}\\.[a-z-]+$`));
    expect(ITEMS[item]).toBeString();
    expect(title).not.toBe("");
    expect(spec).toMatch(/^\d/);
  }
  const titles = Object.values(CHECKS).map((check) => check.title);
  expect(new Set(titles).size).toBe(titles.length);
});

describe.skipIf(!built)("item 1", () => {
  const { restricted: _, badSubject: __, failing: ___, ...four } = TOKENS;

  test("without the tokens for them, three checks are not made", async () => {
    const home = await start();
    const ids = ["1.restricted", "1.bad-subject", "1.check-unavailable"] as const;
    const report = await runLive(home.options({ only: ["2.no-edge", ...ids], tokens: four }));
    for (const id of ids) expect(part(report, id)).toMatchObject({ status: "not_checked", kind: "needs_setup", reason: expect.stringMatching(/^needs /) });
    expect(await check(home, "1.restricted", { otherBoard: undefined })).toMatchObject({ kind: "needs_setup" });
  });

  test("a token that is not as the setup says proves nothing", async () => {
    // One that is good nowhere is refused on the other board too.
    expect(await check(await start(), "1.restricted", { tokens: { ...TOKENS, restricted: "made-up" } })).toMatchObject({
      status: "not_checked",
      kind: "needs_setup",
      reason: "restricted.token must be good on the test board, and it is not",
    });
    const board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    expect(await check(await start(), "1.restricted", { otherBoard: board })).toMatchObject({ status: "not_checked" });
  });

  test("a restricted token that is good at the address of the other board fails", async () => {
    let other = "";
    const { http } = letsIn((token) => token === TOKENS.restricted, "worker");
    const home = await start({ http: (req) => (req.url.includes(other) ? http!(req) : undefined) });
    other = home.otherBoard;
    expect(await check(home, "1.restricted")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^whoami on --other-board .* got an answer/) });
  });

  test("a slow server does not lose the lease of the card that the board's kinds name", async () => {
    // Its lease of 5 s would pass among the answers.
    const home = await start({
      async answer(real, { by, tool }) {
        if (by === "lead" && tool === "send") await Bun.sleep(700);
        return real;
      },
    });
    expect(await check(home, "1.board-kinds")).toMatchObject({ status: "passed" });
  });

  test.each(["card.expire", "card.cascade", "board.move"])("a server that takes %s fails", async (kind) => {
    const home = await start(accepts(({ args }) => args.envelope?.kind === kind));
    expect(await check(home, "1.board-kinds")).toMatchObject({ status: "failed", reason: expect.stringMatching(new RegExp(`^${kind} by the \\w+: wanted bad_envelope, got a receipt`)) });
  });

  test("a token may be refused only when a tool is called, but not by the tool", async () => {
    const none = letsIn((token) => token === undefined, "lead");
    let begun = 0;
    // Only the request that begins a session has no protocol version in a header.
    const late = await start({
      http(req) {
        if (req.headers.has("mcp-protocol-version")) return undefined;
        const taken = none.http!(req);
        if (taken) begun++;
        return taken;
      },
    });
    expect(await check(late, "1.no-token")).toMatchObject({ status: "passed" });
    expect(begun).toBe(1);

    let asked = 0;
    const refusal = { error: true, out: { error: "unauthenticated", message: "no", details: { retry: "no" } } };
    // The four agents of the run ask first.
    const inside = await start({ ...none, answer: (real, { tool }) => (tool === "whoami" && ++asked > 4 ? refusal : real) });
    expect(await check(inside, "1.no-token")).toMatchObject({ status: "failed", reason: expect.stringContaining("got HTTP 200 from the tool whoami") });
  });

  test("a 401 with another body fails, and a host in trouble does not", async () => {
    const answers = (status: number) => ({ http: (req: Request) => (req.method === "POST" && !req.headers.has("authorization") ? new Response("no", { status }) : undefined) });
    expect(await check(await start(answers(401)), "1.no-token")).toMatchObject({ status: "failed", reason: expect.stringContaining("got HTTP 401 with another body") });
    expect(await check(await start(answers(502)), "1.no-token")).toMatchObject({ status: "not_checked", kind: "not_reached" });
  });
});

describe.skipIf(!built)("items 4 to 6", () => {
  test("a server without a limit for heartbeats is not wrong", async () => {
    const home = await start(accepts(({ tool }, { out }) => tool === "heartbeat" && out.error === "rate_limited"));
    expect(await check(home, "6.limited")).toMatchObject({ status: "not_checked", kind: "not_offered", reason: "the server does not limit heartbeats" });
  });

  test("a heartbeat that is refused in time fails, and one that comes too late does not", async () => {
    const refusal = refuses(({ tool }) => tool === "heartbeat", "not_holder");
    expect(await check(await start(refusal), "5.tools")).toMatchObject({ status: "failed", reason: expect.stringContaining("got not_holder") });
    const slow = await start({
      async answer(real, call, answered) {
        if (call.tool === "heartbeat") await Bun.sleep(1_000);
        return refusal.answer!(real, call, answered);
      },
    });
    expect(await check(slow, "6.limited")).toMatchObject({ status: "not_checked", kind: "not_reached", reason: expect.stringContaining("too long for a lease of 1000 ms") });
  });

  test("a second delivery of the same envelope fails", async () => {
    const home = await start({
      answer(real, { by, tool }) {
        if (by !== "worker" || tool !== "inbox" || real.error || real.out.items.length < 2) return real;
        const [first, second] = real.out.items;
        return { error: false, out: { ...real.out, items: [first, { ...first, dseq: second.dseq }, second] } };
      },
    });
    expect(await check(home, "5.send")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the messages in the inbox of the worker: wanted/) });
  });
});

describe.skipIf(!built)("item 8", () => {
  test("a refused reply that closes the assign fails", async () => {
    let refused = false;
    const home = await start({
      answer(real, { by, args }) {
        if (by !== "worker" || args.envelope?.kind !== "result") return real;
        if (real.error) refused = true;
        else if (refused) return { error: true, out: { error: "invalid_reply", message: "closed", details: { reason: "closed", retry: "no" } } };
        return real;
      },
    });
    expect(await check(home, "8.missing")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^result by the worker to the lead \(after the refusals\): wanted it to be accepted, got invalid_reply/) });
  });
});

describe.skipIf(!built)("items 9 to 13", () => {
  /** The lead's inbox without the cascades of the cards that `match` fits. */
  const hides = (match: RegExp) =>
    edits(({ by, tool }) => by === "lead" && tool === "inbox", (out) => {
      out.items = out.items.filter(({ envelope }: { envelope: { kind: string; card?: { id: string } } }) => envelope.kind !== "card.cascade" || !match.test(envelope.card!.id));
    });

  test("a cascade that does not come fails, and the failure says how many did", async () => {
    const home = await start(hides(/\.a1$/));
    expect(await check(home, "11.cascade-order", { limits: { arriveMs: 500 } })).toMatchObject({ status: "failed", reason: "wanted 4 cascades in the inbox of the lead, got 3 in 0.5 s (section 6.6)" });
  });

  test("a server that takes a card for ready does not get by with a list that is right", async () => {
    const home = await start(accepts(({ tool }, { out }) => tool === "claim" && out.error === "not_ready"));
    expect(await check(home, "11.ready")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^claim by the worker \(with no prerequisite completed\): wanted not_ready, got a receipt/) });
  });

  test("a role_denied without a role fails", async () => {
    const home = await start(misnames((_, { out }) => out.error === "role_denied", (out) => delete out.details.role));
    expect(await check(home, "13.claim")).toMatchObject({ status: "failed", reason: expect.stringContaining("role_denied without a role") });
  });

  test("a lease with another end than the claim asked for fails", async () => {
    const home = await start(edits(({ tool }) => tool === "get_card", (out) => (out.lease_expires_at += 5_000)));
    expect(await check(home, "12.expires")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^a lease of 1000 ms from a claim at \d+: lease_expires_at is \d+/) });
  });

  test("a lease that is over before it can be used is not a failure", async () => {
    const slow = await start({
      async answer(real, { tool }) {
        if (tool !== "get_card" || real.error) return real;
        await Bun.sleep(1_200);
        // As the board shows it once the lease has passed.
        const { holder: _, lease_expires_at: __, ...rest } = real.out;
        return { error: false, out: { ...rest, state: "submitted" } };
      },
    });
    expect(await check(slow, "12.expires")).toMatchObject({ status: "not_checked", kind: "not_reached" });
    // A refusal that comes in time is one.
    const quick = await start(refuses(({ by, tool }) => by === "worker" && tool === "transition", "role_denied", { role: "holder" }));
    expect(await check(quick, "12.waiting")).toMatchObject({ status: "failed", reason: expect.stringContaining("got role_denied") });
  });

  test("a card.expire for a card that is over fails", async () => {
    // The transition of the completed card, turned into an expiry.
    const home = await start({
      async answer(real, { by, tool }) {
        if (by !== "lead" || tool !== "inbox" || real.error) return real;
        const out = structuredClone(real.out);
        for (const item of out.items) {
          const { kind, card, board } = item.envelope;
          if (kind === "card.transition" && card.id.endsWith(".completed")) item.envelope = await expiry(board, card.id, 1);
        }
        return { error: false, out };
      },
    });
    expect(await check(home, "12.terminal")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^card\.expire for \S+\.12\.terminal\.completed, which is over/) });
  });
});

describe.skipIf(!built)("item 16", () => {
  const upgrade = (req: Request) => req.headers.get("upgrade") === "websocket";

  test("a server without a wake stream does not fail, and one in the wrong place says so", async () => {
    const home = await start();
    expect(await check(home, "16.wake", { wakeUrl: undefined })).toMatchObject({ status: "not_checked", kind: "needs_setup" });
    const elsewhere = new URL("/nowhere", home.url);
    expect(await check(home, "16.wake", { wakeUrl: elsewhere })).toMatchObject({ status: "not_checked", kind: "not_offered", reason: expect.stringMatching(/^there is no wake stream at \/nowhere \(.+\)\. If it is elsewhere, give --wake-url$/) });
    const none = await start({ http: (req) => (upgrade(req) ? new Response("no", { status: 404 }) : undefined) });
    expect(await check(none, "16.wake-refused")).toMatchObject({ status: "not_checked", kind: "not_offered" });
  });

  test("a lost event is no failure, and neither is one that comes twice", async () => {
    const lossy = await start({ wake: () => [] });
    expect(await check(lossy, "16.wake", { limits: { wakeMs: 500 } })).toMatchObject({ status: "not_checked", kind: "not_offered", reason: "the wake event did not come in 0.5 s, and a server may lose one" });
    const twice = await start({ wake: (event) => [event, event] });
    for (const id of ["16.wake", "16.wake-refused"] as const) expect(await check(twice, id)).toMatchObject({ status: "passed" });
  });

  test("an event that does not fit the spec fails, and so does one for another agent", async () => {
    const loud = await start({ wake: (event) => [{ ...event, payload: { text: "the whole message" } }] });
    expect(await check(loud, "16.wake")).toMatchObject({ status: "failed", reason: expect.stringMatching(/does not fit the spec's schema/) });
    const wrong = await start({ wake: (event) => [{ ...event, recipient: IDS.worker }] });
    expect(await check(wrong, "16.wake")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^a wake event on the stream of the lead, member recipient: /) });
  });
});

describe.skipIf(!built)("items 17 and 21", () => {
  test("a server that takes no envelope as text is not wrong", async () => {
    const home = await start(refuses(({ args }) => typeof args.envelope === "string", "bad_request", { path: "envelope", retry: "changed" }));
    expect(await check(home, "17.duplicate")).toMatchObject({ status: "not_checked", kind: "not_offered", reason: "this server takes no envelope as text" });
  });

  test("a right hash of an envelope that arrives changed fails", async () => {
    const home = await start(
      edits(({ by, tool }) => by === "worker" && tool === "inbox", ({ items }) => {
        for (const { envelope } of items) if (envelope.payload.n === 100) envelope.payload.n = "1.0e2";
      }),
    );
    expect(await check(home, "17.hash")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the envelope in the inbox of the worker/) });
  });

  test("a home record that is not there, or has no ticket to compare with, is no failure", async () => {
    const home = await start();
    expect(await check(home, "21.record", { homeUrl: new URL("/nowhere", home.url) })).toMatchObject({ status: "not_checked", kind: "not_offered", reason: "there is no home record at /nowhere: give --home-url" });
    expect(await check(home, "21.record", { home: undefined })).toMatchObject({ status: "not_checked", kind: "needs_setup", reason: expect.stringMatching(/^the record verifies, but /) });
  });

  test("a home record that names another home, or is for another board, fails", async () => {
    const home = await start();
    expect(await check(home, "21.record", { home: `https://other.example/boards/${home.board}` })).toMatchObject({ status: "failed", reason: expect.stringMatching(/^home in the home record: wanted "https:\/\/other\.example/) });
    expect(await check(home, "21.record", { homeUrl: homeUrlOf(home.url, home.otherBoard) })).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the home record does not verify: /) });
  });
});

describe.skipIf(!built)("item 27", () => {
  const ids = (Object.keys(CHECKS) as CheckId[]).filter((id) => CHECKS[id].item === 27);

  test("a server that never holds a call is not wrong", async () => {
    // It takes the argument, and answers at once.
    const home = await start({
      request(call) {
        const { wait_ms, ...args } = call.args;
        return call.tool === "inbox" && Number.isInteger(wait_ms) && wait_ms >= 0 && wait_ms <= 50_000 ? { ...call, args } : call;
      },
    });
    const report = await runLive(home.options({ only: ids }));
    expect(report.items[26]).toMatchObject({ status: "passed", parts: { passed: ids.length - 1, not_applicable: 1 } });
  });

  test("a server that does not list wait_ms passes with one check", async () => {
    const home = await start(GOOD["27.unlisted"]);
    const report = await runLive(home.options({ only: ids }));
    expect(report.items[26]).toMatchObject({ status: "passed", parts: { passed: 1, not_applicable: ids.length - 1 } });
    expect(part(report, "27.arrives").reason).toBe("the server does not list wait_ms");
  });
});
