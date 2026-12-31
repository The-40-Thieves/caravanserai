// What single checks (src/live/checks) say when they cannot tell, and wrong
// servers beyond the one that faults.ts has for each of them.

import { canonicalize } from "@caravanserai/jcs";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { type Call, Seen } from "../../src/live/agent";
import { homeUrlOf } from "../../src/live/args";
import { expiry } from "../../src/live/checks/steps";
import { Ctx, type Shared } from "../../src/live/context";
import { CHECKS, type CheckId, ITEMS } from "../../src/live/items";
import { Net } from "../../src/live/net";
import type { Report } from "../../src/live/report";
import { type RunOptions, runLive } from "../../src/live/run";
import { inTime } from "./expected";
import { accepts, edits, GOOD, late, letsIn, misnames, refuses } from "./faults";
import { built, type Fault, IDS, type LiveHome, liveHome, TOKENS, type ToolCall } from "./home";

// The usual 5 s are too few on a busy machine.
setDefaultTimeout(180_000);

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
/** The result of one check against `home`, also when that is too slow for it. */
const once = async (home: LiveHome, id: CheckId, more?: Partial<RunOptions>, run = (one: () => Promise<Report>) => one()) => part(await run(() => runLive(home.options({ only: [id], policyIsSet: true, ...more }))), id);
/** The same, but not when only the machine was too slow. */
const check = (home: LiveHome, id: CheckId, more?: Partial<RunOptions>) => once(home, id, more, inTime);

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

  test("a server may refuse the other board as a wrong argument, and at its address with HTTP 403", async () => {
    const makes = ["send", "claim", "heartbeat", "transition", "link"];
    const argument = (tools: (tool: string) => boolean): Partial<Fault> => misnames(({ by, tool }, { out }) => by === undefined && out.error === "wrong_board" && tools(tool), (out) => Object.assign(out, { error: "bad_request", details: { path: "board", retry: "changed" } }));
    expect(await check(await start(argument((tool) => !makes.includes(tool))), "1.restricted")).toMatchObject({ status: "passed" });
    // An envelope for another board has a code of its own.
    expect(await check(await start(argument((tool) => tool === "claim")), "1.restricted")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^claim on --other-board .* got bad_request/) });
    let other = "";
    const forbids = await start({ http: (req) => (req.url.includes(other) && req.headers.get("authorization")?.endsWith(TOKENS.restricted) ? new Response("no", { status: 403 }) : undefined) });
    other = forbids.otherBoard;
    expect(await check(forbids, "1.restricted")).toMatchObject({ status: "passed" });
  });

  test("a server that refuses the session may say after that only that there is none", async () => {
    for (const status of [400, 404]) {
      let other = "";
      let n = 0;
      const home = await start({ http: (req) => (req.url.includes(other) && req.headers.get("authorization")?.endsWith(TOKENS.restricted) ? new Response("no", { status: ++n === 1 ? 403 : status }) : undefined) });
      other = home.otherBoard;
      expect(await check(home, "1.restricted")).toMatchObject({ status: "passed" });
      expect(n).toBeGreaterThan(10);
    }
  });

  test.each(["get_card", "heartbeat", "transition", "link"])("a restricted token that gets through to the cards of the other board with %s fails", async (name) => {
    const home = await start({ answer: (real, { by, tool, args }) => (by === undefined && tool === name ? { error: true, out: { error: "unknown_card", message: "none", details: { card: args.card_id, retry: "changed" } } } : real) });
    expect(await check(home, "1.restricted")).toMatchObject({ status: "failed", reason: expect.stringMatching(new RegExp(`^${name} on --other-board .* got unknown_card`)) });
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

  test("a server that refuses board.move only for its message ID or its edge fails", async () => {
    // Without a look at the kind, the edge is the next thing that is wrong with it.
    const home = await start(misnames(({ args }) => args.envelope?.kind === "board.move" && !args.envelope.message_id.startsWith("board."), (out) => Object.assign(out, { error: "no_edge", details: { retry: "no" } })));
    expect(await check(home, "1.board-kinds")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^board\.move by the outsider: wanted bad_envelope, got no_edge/) });
  });

  test("a host in trouble does not fail the check for a token check that cannot decide", async () => {
    const answers = (status: number): Partial<Fault> => ({ http: (req) => (req.headers.get("authorization")?.endsWith(TOKENS.failing) ? new Response("no", { status }) : undefined) });
    for (const status of [429, 502, 504]) expect(await check(await start(answers(status)), "1.check-unavailable")).toMatchObject({ status: "not_checked", kind: "not_reached", reason: `a request with failing.token: wanted HTTP 503, got HTTP ${status}` });
    expect(await check(await start(answers(503)), "1.check-unavailable")).toMatchObject({ status: "passed" });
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

describe.skipIf(!built)("items 2 and 3", () => {
  test.each(["claim", "heartbeat", "transition", "link", "card.handoff"])("a server that asks for no edge for a %s fails", async (what) => {
    const home = await start(accepts(({ by, tool, args }) => by === "outsider" && [tool, args.envelope?.kind].includes(what)));
    expect(await check(home, "2.no-edge")).toMatchObject({ status: "failed", reason: expect.stringMatching(new RegExp(`^${what} by the outsider: wanted no_edge, got a receipt`)) });
  });

  /** An edge that the policy must not have, and a server that says no all the same. */
  const lies = (subject: string, resource: string, match: (envelope: ToolCall["args"]) => unknown): Partial<Fault> => ({
    edges: (rows) => [...rows, { subject, action: "send:card.notify", resource }],
    ...refuses(({ args }) => Boolean(args.envelope && match(args.envelope)), "no_edge", { agent: resource, retry: "no" }),
  });
  test.each([
    ["3.owner", lies(IDS.reviewer, IDS.lead, ({ payload }) => payload.owner === IDS.lead)],
    ["3.reviewer", lies(IDS.lead, IDS.outsider, ({ payload }) => payload.reviewer === IDS.outsider)],
    ["3.handoff", lies(IDS.worker, IDS.reviewer, ({ kind, payload }) => kind === "card.handoff" && payload.to === IDS.reviewer)],
  ] as [CheckId, Partial<Fault>][])("%s fails for a server that refuses the name and stores the write", async (id, fault) => {
    expect(await check(await start(fault), id)).toMatchObject({ status: "failed", reason: expect.stringMatching(/the server stored a write it did not return|after refused writes/) });
  });
});

describe.skipIf(!built)("items 4 to 6", () => {
  test("a server that knows a message ID without its sender fails", async () => {
    const used = new Set<string>();
    const home = await start({
      answer(real, { by, args }) {
        const { message_id, kind } = args.envelope ?? {};
        if (by === "lead" && kind === "message") used.add(message_id);
        return by === "worker" && used.has(message_id) ? { error: true, out: { error: "conflict", message: "used", details: { stored: `sha256:${"0".repeat(64)}`, retry: "changed" } } } : real;
      },
    });
    expect(await check(home, "4.payload")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^message by the worker to the lead \(a message ID that the lead has used\): wanted it to be accepted, got conflict/) });
  });

  test.each([["another kind", "kind"], ["a card", "card"], ["a reply_to", "reply_to"]])("a server that does not compare %s fails", async (note, member) => {
    const home = await start(accepts(({ args }, { out }) => out.error === "conflict" && (member === "kind" ? args.envelope.kind === "assign" : args.envelope[member] !== undefined)));
    expect(await check(home, "4.payload")).toMatchObject({ status: "failed", reason: expect.stringMatching(new RegExp(`\\(a used message ID and ${note}\\): wanted conflict, got a receipt`)) });
  });

  test("a limit that is over when the heartbeat is sent again shows nothing", async () => {
    let limited = 0;
    const home = await start(accepts(({ tool }, { out }) => tool === "heartbeat" && out.error === "rate_limited" && ++limited > 1));
    expect(await check(home, "6.limited")).toMatchObject({ status: "not_checked", kind: "not_reached", reason: expect.stringMatching(/^the limit for heartbeats was over/) });
  });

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
    expect(await once(slow, "6.limited")).toMatchObject({ status: "not_checked", kind: "not_reached", reason: expect.stringContaining("too long for a lease of 1000 ms") });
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
  test.each(["failed", "canceled", "rejected"])("a result with the status %s that does not close the assign fails", async (status) => {
    const over = new Set<string>();
    const takes = accepts(({ args }, { out }) => out.details?.reason === "closed" && over.has(args.envelope.reply_to));
    const home = await start({
      answer(real, call, answered) {
        const { kind, payload, reply_to } = call.args.envelope ?? {};
        if (kind === "result" && !real.error && payload.status === status) over.add(reply_to);
        return takes.answer!(real, call, answered);
      },
    });
    expect(await check(home, "8.closed")).toMatchObject({ status: "failed", reason: expect.stringContaining(`(after the result ${status}): wanted invalid_reply, got a receipt`) });
  });

  test("a message that replies to an assign for someone else must be refused too", async () => {
    const home = await start(accepts(({ args }, { out }) => args.envelope?.kind === "message" && out.details?.reason === "not_addressed"));
    expect(await check(home, "8.not-addressed")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^message by the worker to the lead \(to an assign for the reviewer\): wanted invalid_reply/) });
  });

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
  test.each(["9.undeclared", "9.failed", "9.duplicate"] as const)("%s fails when the refused link has changed the card", async (id) => {
    let asked = 0;
    const home = await start(edits(({ tool, args }) => tool === "get_card" && args.card_id.endsWith(`.${id}.b`) && ++asked > 1, (out) => out.generation++));
    expect(await check(home, id)).toMatchObject({ status: "failed", reason: expect.stringMatching(/^card \S+ after refused writes, member generation: wanted 1, got 2/) });
  });

  test.each([["link by the lead", "link"], ["card.handoff by the lead", "card.handoff"], ["transition by the lead", "transition"]])("a server that takes a %s with an old generation fails", async (what, kind) => {
    const home = await start(accepts(({ by, tool, args }, { out }) => by === "lead" && out.error === "stale_generation" && [tool, args.envelope?.kind].includes(kind) && (args.generation ?? args.envelope.card.generation) < out.details.current));
    expect(await check(home, "10.generation")).toMatchObject({ status: "failed", reason: expect.stringMatching(new RegExp(`^${what}.*: wanted stale_generation, got a receipt`)) });
  });

  test("cascades in the order of a dictionary fail", async () => {
    const home = await start(
      edits(({ by, tool }) => by === "lead" && tool === "inbox", (out) => {
        // Only the order of the first two changes, and with it that of the two that wait on them.
        const rank = (id: string) => ["a", "B", "A1", "z9"].findIndex((name) => id.endsWith(`.11.cascade-order.${name}`));
        const found = out.items.filter(({ envelope }: { envelope: { kind: string } }) => envelope.kind === "card.cascade");
        const ids = found.map(({ envelope }: { envelope: { card: { id: string } } }) => envelope.card.id).sort((a: string, b: string) => rank(a) - rank(b));
        for (const [i, item] of found.entries()) item.envelope.card.id = ids[i];
      }),
    );
    expect(await check(home, "11.cascade-order")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the order of the cascades/) });
  });

  test("a card that its owner cancels has its cascades too", async () => {
    const home = await start(hides(/\.d1$/));
    expect(await check(home, "11.cascade-bytes", { limits: { arriveMs: 500 } })).toMatchObject({ status: "failed", reason: expect.stringMatching(/^wanted 1 cascades/) });
  });

  test("a holder that owns the card, or waits for input, does not complete it without the review", async () => {
    for (const [nth, what] of [[1, "an owner"], [2, "one that waits"]] as const) {
      let n = 0;
      const home = await start(accepts(({ by, tool, args }) => by === "lead" && tool === "transition" && args.to === "completed" && ++n === nth));
      expect([what, await check(home, "13.complete")]).toMatchObject([what, { status: "failed", reason: expect.stringMatching(/^transition by the lead \(to completed\): wanted illegal_transition, got a receipt/) }]);
    }
    const denied = await start(misnames(({ by, args }, { out }) => by === "lead" && args.to === "completed" && out.details?.from === "input-required", (out) => Object.assign(out, { error: "role_denied", details: { role: "reviewer", retry: "no" } })));
    expect(await check(denied, "13.complete")).toMatchObject({ status: "passed" });
    // No other refusal will do.
    const wrong = await start(misnames(({ by, args }, { out }) => by === "lead" && args.to === "completed" && out.details?.from === "input-required", (out) => Object.assign(out, { error: "not_holder", details: { retry: "no" } })));
    expect(await check(wrong, "13.complete")).toMatchObject({ status: "failed", reason: expect.stringContaining("wanted illegal_transition, got not_holder") });
  });

  /** The lead's inbox without the cascades of the cards that `match` fits. */
  const hides = (match: RegExp) =>
    edits(({ by, tool }) => by === "lead" && tool === "inbox", (out) => {
      out.items = out.items.filter(({ envelope }: { envelope: { kind: string; card?: { id: string } } }) => envelope.kind !== "card.cascade" || !match.test(envelope.card!.id));
    });

  test("a cascade that does not come fails, and the failure says how many did", async () => {
    const home = await start(hides(/\.A1$/));
    expect(await check(home, "11.cascade-order", { limits: { arriveMs: 500 } })).toMatchObject({ status: "failed", reason: "wanted 4 cascades in the inbox of the lead, got 3 in 0.5 s (section 6.6)" });
  });

  test("a server that takes a card for ready does not get by with a list that is right", async () => {
    const home = await start(accepts(({ tool }, { out }) => tool === "claim" && out.error === "not_ready"));
    expect(await check(home, "11.ready")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^claim by the worker \(with no prerequisite completed\): wanted not_ready, got a receipt/) });
  });

  test("a server that takes a link and does not wait for it fails", async () => {
    const linked = new Set<string>();
    const isLink = ({ tool, args }: ToolCall, real: Call) => {
      if (tool === "link" && !real.error) linked.add(args.card_id);
    };
    const early = await start({
      answer(real, call, answered) {
        isLink(call, real);
        if (call.by !== "worker" || call.tool !== "ready" || real.error) return real;
        // Once the prerequisite is over that the card was made with.
        const waits = [...linked].filter((id) => real.out.cards.every((card: { id: string }) => card.id !== id && card.id !== id.replace(/d$/, "p1")));
        return edits(() => true, ({ cards }) => cards.unshift(...waits.map((id) => ({ ...cards[0], id })))).answer!(real, call, answered);
      },
    });
    expect(await check(early, "11.ready")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the cards that ready lists to the worker with one of two prerequisites completed: wanted \["p2"\], got \["d","p2"\]/) });
    const quiet = await start({
      answer(real, call, answered) {
        isLink(call, real);
        return edits(({ by, tool }) => by === "lead" && tool === "inbox", (out) => {
          out.items = out.items.filter(({ envelope }: { envelope: { kind: string; card?: { id: string } } }) => envelope.kind !== "card.cascade" || !linked.has(envelope.card!.id));
        }).answer!(real, call, answered);
      },
    });
    expect(await check(quiet, "11.cascade-bytes", { limits: { arriveMs: 500 } })).toMatchObject({ status: "failed", reason: expect.stringMatching(/^wanted 1 cascades/) });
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
    expect(await once(slow, "12.expires")).toMatchObject({ status: "not_checked", kind: "not_reached" });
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
    expect(await check(home, "12.terminal")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^card\.expire for completed, which is over/) });
  });
});

describe.skipIf(!built)("item 16", () => {
  const upgrade = (req: Request) => req.headers.get("upgrade") === "websocket";

  test("a server without a wake stream does not fail, and one in the wrong place says so", async () => {
    const home = await start();
    expect(await check(home, "16.wake", { wakeUrl: undefined })).toMatchObject({ status: "not_checked", kind: "needs_setup" });
    const elsewhere = new URL("/nowhere", home.url);
    expect(await check(home, "16.wake", { wakeUrl: elsewhere })).toMatchObject({ status: "not_checked", kind: "not_offered", reason: expect.stringMatching(/^there is no wake stream at \/\.\.\. \(.+\)\. If it is elsewhere, give --wake-url$/) });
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

  test("an event with the epoch or the card of another delivery fails, and one without a card does not", async () => {
    const other = "0".repeat(26);
    const old = await start({ wake: (event) => [{ ...event, epoch: other }] });
    expect(await check(old, "16.wake")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the wake event with dseq 1, beside the inbox of the lead, member epoch: wanted /) });
    const wrong = await start({ wake: (event) => [{ ...event, card: "another" }] });
    expect(await check(wrong, "16.wake")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the wake event with dseq 1, beside the inbox of the lead, member card: wanted "a", got "another"/) });
    const bare = await start({ wake: ({ card: _, ...event }) => [event] });
    expect(await check(bare, "16.wake")).toMatchObject({ status: "passed" });
  });

  test("a heartbeat that the reviewer of the card hears of fails", async () => {
    const home = await start({
      async answer(real, { by, tool }) {
        const out = structuredClone(real.out);
        if (by === "reviewer" && tool === "inbox") for (const item of out.items) if (item.envelope.kind === "message") item.dseq++;
        return { ...real, out };
      },
    });
    expect(await check(home, "16.heartbeat")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the dseq of the message to the reviewer after a heartbeat: wanted 3, got 4/) });
  });
});

describe.skipIf(!built)("item 14", () => {
  test("a receipt that is good, but for another envelope than the one that was sent, fails", async () => {
    const home = await start({ answer: (real, { args }, { receipts }) => (args.envelope?.payload.n === 2 ? { error: false, out: receipts.at(-1)! } : real) });
    expect(await check(home, "14.segment")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^check 7 of section 8\.5: seq 3: envelope is not the hash of the envelope that was sent/) });
  });

  test("a receipt that no agent saw is not passed over", async () => {
    const home = await start({
      async answer(real, { by, args }) {
        // Someone else writes between the first message and the second.
        if (by === "lead" && args.envelope?.payload.n === 1) await home.host.send(IDS.reviewer, { v: 1, board: home.board, message_id: "theirs", recipient: "@board", kind: "card.create", card: { id: "theirs" }, payload: { title: "t" } });
        return real;
      },
    });
    expect(await check(home, "14.segment")).toMatchObject({ status: "not_checked", kind: "not_reached", reason: expect.stringMatching(/^no agent saw the receipts with seq 4: /) });
  });

  test("on an older board it says that seq 1 is missing", async () => {
    const home = await start();
    await check(home, "14.segment");
    // Mail that a run left when it broke off, with a receipt between that nobody sees.
    const lead = await home.as("lead");
    const left = (id: string, more: object) => lead.call("send", { envelope: { v: 1, board: home.board, message_id: `cvlive.earlierrun.${id}`, ...more } });
    const mail = { recipient: IDS.worker, kind: "message", payload: {} };
    const card = { recipient: "@board", kind: "card.create", card: { id: "cvlive.earlierrun.a" }, payload: { title: "a" } };
    expect([await left("m1", mail), await left("m2", card), await left("m3", mail)].map(({ error }) => error)).toEqual([false, false, false]);
    expect(await check(home, "14.segment")).toMatchObject({ status: "not_checked", kind: "needs_setup", reason: expect.stringMatching(/use a new board$/) });
  });
});

describe.skipIf(!built)("items 17 and 21", () => {
  test("a server that takes no envelope as text is not wrong", async () => {
    const home = await start(refuses(({ args }) => typeof args.envelope === "string", "bad_request", { path: "envelope", retry: "changed" }));
    expect(await check(home, "17.duplicate")).toMatchObject({ status: "not_checked", kind: "not_offered", reason: "this server takes no envelope as text" });
  });

  test("a parser before the tool may refuse a lone surrogate, with HTTP or with JSON-RPC", async () => {
    const answers = async (response: () => Response) => check(await start({ body: (text) => (text.includes('{"text":"\\ud800"}') ? response() : undefined) }), "17.refused");
    expect(await answers(() => new Response("no", { status: 422 }))).toMatchObject({ status: "passed" });
    expect(await answers(() => Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }))).toMatchObject({ status: "passed" });
    expect(await answers(() => new Response("no", { status: 401 }))).toMatchObject({ status: "not_checked", kind: "not_reached" });
    expect(await answers(() => new Response("no", { status: 500 }))).toMatchObject({ status: "failed", reason: expect.stringContaining("got HTTP 500") });
  });

  test("a right hash of an envelope that arrives changed fails", async () => {
    const home = await start(
      edits(({ by, tool }) => by === "worker" && tool === "inbox", ({ items }) => {
        for (const { envelope } of items) if (envelope.payload.n === 100) envelope.payload.n = "1.0e2";
      }),
    );
    expect(await check(home, "17.hash")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the envelope in the inbox of the worker/) });
  });

  test("the home that wrote the first receipt has a since of 1", async () => {
    // Signed with a key of its own: the seed is the hash of a public label.
    const seed = createHash("sha256").update("caravanserai live test home").digest();
    const priv = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
    const key = `ed25519:${createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-32).toString("base64url")}`;
    const board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    const home = `https://live.example/boards/${board}`;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const body = { v: 1, board, key, home, since: Number(new URL(req.url).pathname.slice(1)), issued_at: 1 };
        return Response.json({ ...body, sig: sign(null, Buffer.from(`caravanserai/1 home\n${canonicalize(body)}`), priv).toString("base64url") });
      },
    });
    const net = new Net([server.url.origin]);
    try {
      const record = (since: number, run: string) => {
        const seen = new Seen();
        seen.rows.push({ receipt: { seq: 1, message_id: "cvlive.testtestte.m1" } });
        const options = { board, key, home, homeUrl: new URL(`/${since}`, server.url) } as RunOptions;
        return CHECKS["21.record"].run(new Ctx("21.record", { agents: {} as Shared["agents"], options, run, net, seen, mid: () => "", redact: (text) => text }));
      };
      await record(1, "cvlive.testtestte");
      await expect(record(2, "cvlive.testtestte")).rejects.toThrow("since in the record of the home that wrote the first receipt of the board: wanted 1, got 2");
      // The board may have moved since another run wrote that receipt.
      await record(2, "cvlive.anotherrun");
    } finally {
      net.close();
      server.stop(true);
    }
  });

  test("a home record that is not there, or has no ticket to compare with, is no failure", async () => {
    const home = await start();
    expect(await check(home, "21.record", { homeUrl: new URL("/nowhere", home.url) })).toMatchObject({ status: "not_checked", kind: "not_offered", reason: "there is no home record at /...: give --home-url" });
    expect(await check(home, "21.record", { home: undefined })).toMatchObject({ status: "not_checked", kind: "needs_setup", reason: expect.stringMatching(/^the record verifies, but /) });
  });

  test("a home record that names another home than an old ticket is no failure, and one for another board is", async () => {
    const home = await start();
    expect(await check(home, "21.record", { home: `https://other.example/boards/${home.board}` })).toMatchObject({ status: "not_checked", kind: "needs_setup", reason: expect.stringMatching(/^the record verifies, but the ticket names another address than its "https:\/\/live\.example/) });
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

  test("a server that is slow is not wrong, and neither is one that is late once", async () => {
    const slow = await start({
      async answer(real, { by, tool, args }) {
        // Not the calls that only empty the inbox: they would take a minute.
        if (by === "worker" && tool === "inbox" && args.limit !== 200) await Bun.sleep(1_600);
        return real;
      },
    });
    const report = await runLive(slow.options({ only: ["27.arrives", "27.not-held"] }));
    expect(report.items[26]!.checks.filter(({ status }) => status === "passed")).toHaveLength(2);
    for (const id of ["27.arrives", "27.not-held"] as const) {
      let n = 0;
      const once = await start({ answer: (real, call, answered) => (call.args.wait_ms >= 20_000 && ++n === 1 ? late.answer!(real, call, answered) : real) });
      expect([id, await check(once, id)]).toMatchObject([id, { status: "passed" }]);
    }
  });

  test("a call that is held only when the page has no room for what is new fails", async () => {
    const home = await start({
      async answer(real, { tool, args }) {
        if (tool === "inbox" && args.wait_ms >= 20_000 && args.seen > 0 && args.limit === 1) await Bun.sleep(2_000);
        return real;
      },
    });
    expect(await check(home, "27.not-held")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^inbox by the worker \(\{"wait_ms":20000,"seen":\d+,"limit":1\}\): the answer took/) });
  });

  test("a call that is held although the delivery is there, and gives an empty page then, fails", async () => {
    let n = 0;
    const home = await start({
      async answer(real, { tool, args }) {
        if (tool !== "inbox" || args.wait_ms !== 20_000 || real.out.items.length === 0 || ++n % 2 === 0) return real;
        await Bun.sleep(2_000);
        return { error: false, out: { ...real.out, items: [] } };
      },
    });
    expect(await check(home, "27.arrives")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^an inbox call that waited was held for \d+ ms/) });
  });

  test("a page that a call read before its wait does not pass, and one early answer does no harm", async () => {
    // It wakes at once when the delivery comes, and gives the page as it was when the call came.
    const old = (times: number): Partial<Fault> => {
      const came = new WeakMap<ToolCall, number>();
      let n = 0;
      return {
        request(call) {
          came.set(call, Date.now());
          return call;
        },
        answer: (real, call) =>
          call.args.wait_ms === 20_000 && real.out.items[0]?.receipt.committed_at >= came.get(call)! && ++n <= times ? { error: false, out: { ...real.out, items: [] } } : real,
      };
    };
    // A server may answer early for any reason, so this is no failure.
    expect(await check(await start(old(Infinity)), "27.arrives")).toMatchObject({ status: "not_checked", kind: "not_offered", reason: expect.stringMatching(/^each call that waited when the delivery came gave a page without it, 3 times/) });
    expect(await check(await start(old(1)), "27.arrives")).toMatchObject({ status: "passed" });
    // One that holds no call for longer than it takes the delivery to come.
    const short = await start({ request: (call) => (call.args.wait_ms === 20_000 ? { ...call, args: { ...call.args, wait_ms: 310 } } : call) });
    expect(await check(short, "27.arrives")).toMatchObject({ status: "passed" });
  });

  test("a call that begins after the delivery and does not have it fails", async () => {
    let isSent = false;
    const after = new WeakSet<ToolCall>();
    let n = 0;
    const home = await start({
      request(call) {
        if (isSent) after.add(call);
        return call;
      },
      answer(real, call) {
        if (call.by === "lead" && call.tool === "send" && call.args.envelope.kind === "message") isSent = true;
        if (call.by !== "worker" || call.tool !== "inbox" || call.args.wait_ms !== 20_000 || real.out.items.length === 0) return real;
        // Only calls that came after the answer to the send count, however long
        // that took. Several: the first may have left before the lead had it.
        if (after.has(call)) n++;
        return n <= 5 ? { error: false, out: { ...real.out, items: [] } } : real;
      },
    });
    expect(await check(home, "27.arrives")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the page of an inbox call that waited, after others: wanted \["cvlive\S+"\], got \[\]/) });
  });

  test("a seen of 2^53 is out of range", async () => {
    const home = await start({ answer: (real, { tool, args }) => (tool === "inbox" && args.seen === 2 ** 53 ? { error: false, out: { epoch: "0".repeat(26), cursor: 0, items: [] } } : real) });
    expect(await check(home, "27.range")).toMatchObject({ status: "failed", reason: expect.stringContaining('"seen":9007199254740992') });
  });

  test("a server that does not list wait_ms passes with one check", async () => {
    const home = await start(GOOD["27.unlisted"]);
    const report = await runLive(home.options({ only: ids }));
    expect(report.items[26]).toMatchObject({ status: "passed", parts: { passed: 1, not_applicable: ids.length - 1 } });
    expect(part(report, "27.arrives").reason).toBe("the server does not list wait_ms");
  });
});

describe.skipIf(!built)("item 24", () => {
  test.each(["card_exists", "unsupported_version", "stale_epoch", "wrong_board", "too_large"])("a server with another retry class for %s fails", async (code) => {
    const home = await start(misnames((_, { out }) => out.error === code, (out) => (out.details.retry = "same")));
    expect(await check(home, "24.retry")).toMatchObject({ status: "failed", reason: expect.stringContaining(`: ${code} with details.retry: wanted "changed", got "same"`) });
  });

  test("a held call whose token ran out may say that the same call is good again", async () => {
    const ranOut = (tool: string, retry: string) => {
      let n = 0;
      return start({ answer: (real, call) => (call.by === "worker" && call.tool === tool && (tool !== "inbox" || call.args.wait_ms === 300) && ++n === 1 ? { error: true, out: { error: "unauthenticated", message: "ran out", details: { retry } } } : real) });
    };
    const retries = async (home: LiveHome) => part(await runLive(home.options({ only: ["2.one-way", "27.same-page", "24.retry"] })), "24.retry");
    expect(await retries(await ranOut("inbox", "same"))).toMatchObject({ status: "passed" });
    for (const [tool, retry] of [["inbox", "changed"], ["send", "same"]] as const) {
      expect([tool, await retries(await ranOut(tool, retry))]).toMatchObject([tool, { status: "failed", reason: expect.stringContaining(`${tool}: unauthenticated with details.retry: wanted "no", got "${retry}"`) }]);
    }
  });

  test("a large body and another board may be refused before the tools", async () => {
    const home = await start({
      body: (text) => (text.length > 200_000 ? new Response("too large", { status: 413 }) : undefined),
      answer: (real) => (real.out.error === "wrong_board" ? { error: true, out: { error: "unauthenticated", message: "not for this board", details: { retry: "no" } } } : real),
    });
    expect(await check(home, "24.retry")).toMatchObject({ status: "passed" });
    const broken = await start({ body: (text) => (text.length > 200_000 ? new Response("oh no", { status: 500 }) : undefined) });
    expect(await check(broken, "24.retry")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^send by the lead \(with 300,000 characters\): wanted too_large, got HTTP 500 without a tool result/) });
  });
});

describe.skipIf(!built)("item 23", () => {
  const says = (match: (call: ToolCall) => boolean, change: (out: Call["out"]) => void) => misnames((call, { out }) => call.tool === "get_card" && out.error === "unknown_card" && match(call), change);

  test("a hidden card with a refusal of its own fails, whoever asks and whatever differs", async () => {
    for (const change of [(out: Call["out"]) => (out.message = "not for you"), (out: Call["out"]) => (out.details.state = "submitted")]) {
      const early = await start(says(({ args }) => args.card_id.endsWith(".23.parties.d"), change));
      expect(await check(early, "23.parties")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the refusal to the worker for a card that is hidden \(before the card is ready\)/) });
    }
    for (const by of ["worker", "reviewer"] as const) {
      let n = 0;
      const over = await start(says((call) => call.by === by && call.args.card_id.endsWith(".held") && ++n >= (by === "worker" ? 1 : 2), (out) => (out.message = "this card is over")));
      expect(await check(over, "23.hidden")).toMatchObject({ status: "failed", reason: expect.stringMatching(new RegExp(`^the refusal to the ${by} for a card that is hidden \\(a card (that it held|of others that is over)\\)`)) });
    }
  });

  test("a refusal that names its request or the time is not wrong", async () => {
    let n = 7;
    const texts: (() => string)[] = [
      () => `[request ${++n}]  no\ncard`,
      () => `${crypto.randomUUID()}: no card`,
      // Short ones are now and then all digits.
      () => `no card (${Math.floor(Math.random() * 65536).toString(16)})`,
      // One that has a "-", a "_" or a "." at any place, or at none.
      () => `no card (req=${Buffer.from(crypto.getRandomValues(new Uint8Array(15))).toString("base64url")})`,
      () => `no card (${(++n / 7).toFixed(1)}ms)`,
      // It changes between any two calls, or only now and then.
      () => `${new Date().toISOString()} no card`,
      () => `${new Date(Math.floor(++n / 2) * 1000).toISOString().slice(0, 19)}Z no card`,
    ];
    for (const [i, text] of texts.entries()) {
      const home = await start(says(() => true, (out) => {
        out.message = text();
        out.details.request = text();
      }));
      for (const id of ["23.parties", "23.hidden"] as const) expect([i, id, await check(home, id)]).toMatchObject([i, id, { status: "passed" }]);
    }
  });

  test("one that names its request and says that the card is there fails", async () => {
    let n = 7;
    const isHeld = ({ args }: ToolCall) => args.card_id.endsWith(".held");
    const texts: [there: () => string, none: () => string][] = [
      [() => `[request ${++n}] this card is not for you`, () => `[request ${++n}] there is no such card`],
      [() => `${crypto.randomUUID()} not for you`, () => `${crypto.randomUUID()} not there`],
      // As one word, and with a member that only one of them has.
      [() => `E${++n}:hidden`, () => `E${++n}:none`],
      [() => `forbidden:${crypto.randomUUID()}`, () => `missing:${crypto.randomUUID()}`],
      [() => `no access (exists,req=${crypto.randomUUID()})`, () => `no access (missing,req=${crypto.randomUUID()})`],
      [() => `${crypto.randomUUID()}:forbidden`, () => `${crypto.randomUUID()}:missing`],
    ];
    for (const [i, [there, none]] of texts.entries()) {
      const home = await start(misnames(({ tool }, { out }) => tool === "get_card" && out.error === "unknown_card", (out, call) => (out.message = (isHeld(call) ? there : none)())));
      expect([i, await check(home, "23.hidden")]).toMatchObject([i, { status: "failed", reason: expect.stringMatching(/^the refusal to the reviewer for a card that is hidden .*, member message: wanted/) }]);
    }
    const member = await start(says((call) => !isHeld(call), (out) => (out.details.request = ++n)));
    expect(await check(member, "23.hidden")).toMatchObject({ status: "failed", reason: expect.stringMatching(/member details, member request: wanted \d+, got nothing/) });
  });

  test("refusals that have nothing in common show nothing", async () => {
    let n = 0;
    const home = await start(says(() => true, (out) => (out.message = "no ".repeat(++n))));
    expect(await check(home, "23.hidden")).toMatchObject({ status: "not_checked", kind: "not_offered" });
  });

  test("a server that shows a card to the agent who has handed it off fails", async () => {
    const home = await start({
      async answer(real, { by, tool, args }) {
        if (by !== "lead" || tool !== "get_card" || !real.error || !args.card_id.endsWith(".given")) return real;
        return (await home.as("worker")).call("get_card", args);
      },
    });
    expect(await check(home, "23.hidden")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^get_card by the lead \(a card that it has handed off\): wanted unknown_card, got an answer/) });
  });

  test("a passed lease that only its owner or its former holder still sees fails", async () => {
    for (const by of ["lead", "worker"] as const) {
      const home = await start(edits((call) => call.by === by && call.tool === "get_card", (out) => Object.assign(out, { state: "working", holder: IDS.worker })));
      expect(await check(home, "23.passed-lease")).toMatchObject({ status: "failed", reason: expect.stringMatching(new RegExp(`^the card after its lease, as the ${by} sees it`)) });
    }
  });
});

describe.skipIf(!built)("item 26", () => {
  type Card = { id: string; state: string; owner: string; awaiting?: string };
  /** `list_cards` with other cards than the board's, for the calls that `match` fits. */
  const lists = (match: (args: ToolCall["args"]) => boolean, keep: (card: Card, args: ToolCall["args"]) => boolean) =>
    edits(({ tool, args }) => tool === "list_cards" && match(args), (out, { args }) => (out.cards = out.cards.filter((card: Card) => keep(card, args))));

  test.each(["input-required", "completed", "failed", "canceled", "rejected"])("a list that has no card of state %s fails", async (state) => {
    const home = await start(lists((args) => args.state === state, () => false));
    expect(await check(home, "26.same-cards")).toMatchObject({ status: "failed", reason: expect.stringMatching(new RegExp(`^the cards that list_cards shows to the \\w+ by state ${state}`)) });
  });

  test("a list by role that leaves out cards that are over, or whose lease has passed, fails", async () => {
    const over = await start(lists((args) => args.role === "owner", ({ state }) => state !== "completed"));
    expect(await check(over, "26.same-cards")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the cards that list_cards shows to the lead by role owner/) });
    const passed = await start(lists((args) => args.role === "ready", ({ id }) => !id.endsWith(".passed")));
    expect(await check(passed, "26.same-cards")).toMatchObject({ status: "failed", reason: expect.stringMatching(/by role ready/) });
  });

  test("a server that takes the agent who made a card for its owner fails", async () => {
    // One card was made for the worker, and the worker has handed another to the lead.
    for (const [by, name] of [["worker", "given"], ["lead", "handed"]] as const) {
      const home = await start(edits((call) => call.by === by && call.tool === "list_cards" && call.args.role === "owner", (out) => (out.cards = out.cards.filter(({ id }: Card) => !id.endsWith(`.${name}`)))));
      expect(await check(home, "26.same-cards")).toMatchObject({ status: "failed", reason: expect.stringMatching(new RegExp(`^the cards that list_cards shows to the ${by} by role owner`)) });
    }
  });

  test("a server that ends its pages early is not wrong", async () => {
    const home = await start({ request: (call) => (call.tool === "list_cards" && call.args.limit === 200 ? { ...call, args: { ...call.args, limit: 1 } } : call) });
    expect(await check(home, "26.same-cards")).toMatchObject({ status: "passed" });
  });

  test("pages that go wrong only where cards of others come between fail", async () => {
    const loses = await start(lists((args) => args.role === undefined && args.limit === 2, ({ id }) => !id.endsWith(".T11")));
    expect(await check(loses, "26.pages")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the cards on the pages of list_cards so far/) });
    // It cuts the page first, and looks at the role then.
    const cuts = await start({
      async answer(real, { by, tool, args }) {
        if (by !== "lead" || tool !== "list_cards" || args.role !== "owner" || args.limit !== 2) return real;
        const { role: _, ...rest } = args;
        const lead = await cuts.as("lead");
        const { out } = await lead.call("list_cards", rest);
        return { error: false, out: { ...out, cards: out.cards.filter(({ owner }: Card) => owner === IDS.lead) } };
      },
    });
    const known = await start(edits(({ tool, args }) => tool === "list_cards" && /\.26\.pages\.T13$/.test(args.after), ({ cards }) => cards.shift()));
    expect(await check(known, "26.pages")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the first card after an ID that no card has: wanted "T2"/) });
    expect(await check(cuts, "26.pages")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the cards on the pages of list_cards by role owner|^next, on a page of list_cards by role owner/) });
  });
});
