// How the live run does its work around the checks (src/live/run.ts), what
// its checks are given (src/live/context.ts), and the test home itself.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Seen } from "../../src/live/agent";
import { Ctx } from "../../src/live/context";
import { Net } from "../../src/live/net";
import { Failed, NotChecked } from "../../src/live/outcome";
import { exitCode } from "../../src/live/report";
import { type RunOptions, runLive } from "../../src/live/run";
import { redactor } from "../../src/live/secrets";
import { accepts, edits, refuses } from "./faults";
import { built, type Fault, IDS, type LiveHome, liveHome, TOKENS } from "./home";

// The usual 5 s are too few on a busy machine.
setDefaultTimeout(60_000);

const homes: LiveHome[] = [];
const nets: Net[] = [];
afterEach(async () => {
  for (const net of nets.splice(0)) net.close();
  for (const home of homes.splice(0)) await home.close();
});
async function start(fault?: Partial<Fault>): Promise<LiveHome> {
  const home = await liveHome(fault);
  homes.push(home);
  return home;
}
const run = (home: LiveHome, more?: Partial<RunOptions>) => runLive(home.options({ only: ["2.no-edge"], ...more }));
const reason = (report: Awaited<ReturnType<typeof run>>) => report.items[1]!.checks[0]!.reason;

/** The context of a check, on a home of its own. */
async function context(fault?: Partial<Fault>) {
  const home = await start(fault);
  const [lead, worker, reviewer, outsider] = await Promise.all((["lead", "worker", "reviewer", "outsider"] as const).map((r) => home.as(r)));
  const agents = { lead: lead!, worker: worker!, reviewer: reviewer!, outsider: outsider! };
  // `as` gives each a memory of its own: here they share one, as in a run.
  const seen = new Seen();
  for (const [role, agent] of Object.entries(agents)) Object.assign(agent, { id: IDS[role as keyof typeof IDS], seen });
  const net = new Net([home.url.origin]);
  nets.push(net);
  let n = 0;
  return { home, c: new Ctx("9.x", { agents, options: home.options(), run: "cvlive.testtestte", net, seen, mid: () => `cvlive.testtestte.m${++n}`, redact: redactor(TOKENS) }) };
}
const error = (p: Promise<unknown>): Promise<Error> => p.then(() => Promise.reject(new Error("it ended well")), (e) => e);

describe.skipIf(!built)("a live run", () => {
  test("a server that stores what it refuses fails", async () => {
    // The outsider's message commits, and the answer says that it did not.
    const by = (role: string, kind: string) => ({ by, args }: { by?: string; args: { envelope?: { kind?: string } } }) => by === role && args.envelope?.kind === kind;
    const home = await start({
      edges: (rows) => [...rows, { subject: IDS.outsider, action: "send:message", resource: IDS.lead }],
      ...refuses(by("outsider", "message"), "no_edge", { retry: "no" }),
    });
    const report = await run(home, { policyIsSet: true });
    expect(reason(report)).toMatch(/^seq went from 3 to 5 for one write: the server stored a write it did not return, or someone else is writing to this board \(section 7 step 6\)$/);
    expect(exitCode(report)).toBe(1);
  });

  test("a refused message that arrives all the same fails, and so does a refused card that is there", async () => {
    // The page of the lead has the outsider's message in it, but no seq is missing.
    const inbox = await start(
      edits(({ by, tool }) => by === "lead" && tool === "inbox", ({ items }) => {
        const item = items.find((i: { envelope: { sender: string; message_id: string } }) => i.envelope.sender === IDS.worker);
        if (item) item.envelope = { ...item.envelope, sender: IDS.outsider };
      }),
    );
    expect(reason(await run(inbox))).toMatch(/^the inbox of the lead after refused writes: wanted \["cv-worker cvlive\.\S+"\], got \["cv-outsider cvlive\./);

    let asked = 0;
    const card = await start({
      answer: (real, { tool, args }) =>
        tool === "get_card" && args.card_id.endsWith(".2.no-edge.x") && ++asked > 1
          ? { error: false, out: { id: args.card_id, state: "submitted", generation: 1, lease_epoch: 0, owner: IDS.outsider, title: "x", prerequisites: [] } }
          : real,
    });
    expect(reason(await run(card))).toMatch(/^card x after refused writes: wanted "unknown_card", got \{"id"/);
  });

  test("a refusal by the host's own limits is not a failure", async () => {
    const home = await start({ answer: (real, { by, tool }) => (by === "outsider" && tool === "send" ? { error: true, out: { error: "approval_pending", message: "held", details: { approval: "a", retry: "same" } } } : real) });
    const report = await run(home);
    expect(report.items[1]!.checks[0]).toMatchObject({ status: "not_checked", kind: "not_reached", reason: "message by the outsider to the lead: wanted no_edge, got approval_pending (held)" });
    expect(exitCode(report)).toBe(2);
  });

  test("an answer that does not fit the spec fails the check that asked for it", async () => {
    const home = await start(edits(({ by, tool }) => by === "reviewer" && tool === "inbox", (out) => delete out.epoch));
    // The guard reads that inbox first.
    const report = await run(home);
    expect(report.run.ended).toMatch(/^inbox: the output does not fit the spec's schema/);
    expect(exitCode(report)).toBe(2);
  });

  test("Ctrl+C ends the run and exits 2", async () => {
    const stop = new AbortController();
    // It comes in the middle of the check.
    const home = await start({
      request(call) {
        if (call.by === "outsider" && call.tool === "send") stop.abort();
        return call;
      },
    });
    const report = await run(home, { signal: stop.signal });
    expect(report.run).toMatchObject({ complete: false, ended: "the run was interrupted" });
    expect(report.items[1]!.checks[0]).toMatchObject({ kind: "not_reached", reason: "the run was interrupted" });
    expect(report.written.cards_left_open).toBe(0);
    expect(exitCode(report)).toBe(2);
    const { out } = await (await home.as("lead")).call("list_cards", { board: home.board });
    expect(out.cards.map((c: { state: string }) => c.state)).toEqual(["rejected", "canceled"]);
  });

  test("Ctrl+C still cancels the open cards, and a card that cannot be canceled is counted", async () => {
    let refusing = true;
    const wrong: NonNullable<Fault["request"]> = (call) => (call.tool === "transition" ? { ...call, args: { ...call.args, generation: 99 } } : call);
    const stop = new AbortController();
    const home = await start({
      request(call) {
        // Until the run is interrupted no card can be canceled.
        if (call.by === "outsider" && call.tool === "send") {
          refusing = false;
          stop.abort();
        }
        return refusing ? wrong(call) : call;
      },
    });
    expect((await run(home, { signal: stop.signal })).written.cards_left_open).toBe(0);
    const { out } = await (await home.as("lead")).call("list_cards", { board: home.board });
    expect(out.cards.map((c: { state: string }) => c.state)).toEqual(["rejected", "canceled"]);

    const stuck = await start({ request: wrong });
    expect((await run(stuck)).written.cards_left_open).toBe(2);

    // A card that a wrong policy let the outsider make, and does not let it cancel.
    const made = await start({ edges: (rows) => [...rows, { subject: IDS.outsider, action: "send:card.create", resource: "@board" }] });
    const report = await run(made, { policyIsSet: true });
    expect(reason(report)).toStartWith("card.create by the outsider: wanted no_edge, got a receipt with seq ");
    expect(report.written).toMatchObject({ cards: 3, cards_left_open: 1 });
  });

  test("a card whose answer was lost is canceled, and one that was refused is not looked for", async () => {
    let lost = 0;
    const home = await start({
      async answer(real, { tool, args }) {
        // The write is there, but nobody hears of it in time.
        if (tool === "send" && args.envelope?.card?.id.endsWith(".10.epoch.a") && ++lost === 1) await Bun.sleep(1_500);
        return real;
      },
    });
    const seen: string[][] = [];
    const report = await run(home, { only: ["10.epoch"], limits: { callMs: 1_000 } });
    expect(report.items[9]!.checks[0]).toMatchObject({ status: "not_checked", kind: "not_reached" });
    const { out } = await (await home.as("lead")).call("list_cards", { board: home.board });
    for (const { id, state } of out.cards) seen.push([id.replace(/^cvlive\.[a-z2-7]+\./, ""), state]);
    expect(seen).toEqual([["0.marker", "rejected"], ["10.epoch.a", "canceled"]]);

    const refused = new Seen();
    const ask = refused.asks("x", "send", { envelope: { kind: "card.create", card: { id: "c" } } });
    expect([...refused.open]).toEqual(["c"]);
    await ask({ error: true, out: { error: "no_edge" } });
    expect([...refused.open]).toEqual([]);
  });

  test("a board that stops answering leaves the rest not reached", async () => {
    let gone = false;
    const home = await start({
      async answer(real, { by, tool }) {
        if (by === "outsider" && tool === "send") gone = true;
        if (gone) await Bun.sleep(30_000);
        return real;
      },
    });
    const begin = performance.now();
    const report = await run(home, { limits: { callMs: 2_000, cleanupMs: 500 } });
    expect(performance.now() - begin).toBeLessThan(20_000);
    expect(report.items[1]!.checks[0]).toMatchObject({ status: "not_checked", kind: "not_reached", reason: "no answer in 2 s" });
    expect(report.written.cards_left_open).toBeNull();
    expect(exitCode(report)).toBe(2);
  });

  test("a server that answers everything with rate_limited passes nothing", async () => {
    const home = await start({ answer: () => ({ error: true, out: { error: "rate_limited", message: "wait", details: { retry_after_ms: 20, retry: "same" } } }) });
    const report = await run(home, { limits: { limitMs: 100 } });
    expect(report.run.ended).toBe("the server kept answering rate_limited");
    expect(report.counts).toEqual({ passed: 0, failed: 0, not_checked: 27 });
    expect(exitCode(report)).toBe(2);
  });

  test("the report counts what was written and verifies its receipts", async () => {
    const home = await start();
    const report = await run(home);
    const receipts = home.receipts();
    expect(report.written.receipts).toBe(receipts.length);
    expect(report.chain).toEqual({ receipts: receipts.length, links: receipts.length - 1, unseen: 0, from_start: true });
    expect(report.run.id).toMatch(/^cvlive\.[a-z2-7]{10}$/);
    for (const r of receipts) expect(r.message_id as string).toStartWith(`${report.run.id}.m`);
  });
});

describe.skipIf(!built)("the context of a check", () => {
  test("a message says who did what, and what came of it", async () => {
    const { c } = await context();
    const { L, W, O } = c;
    const call = await c.send(L, c.envelope("message", W));
    expect(c.ok(call).seq).toBe(1);
    expect(() => c.refused(call, "no_edge")).toThrow(new Failed("message by the lead to the worker: wanted no_edge, got a receipt with seq 1"));
    const none = await c.send(O, c.create("a"));
    expect(() => c.ok(none)).toThrow(/^card\.create by the outsider: wanted it to be accepted, got no_edge \(/);
    expect(c.refused(none, "no_edge").error).toBe("no_edge");
    c.ok(await c.send(L, c.create("a")));
    const stale = await c.call(W, "claim", { card_id: c.card("a"), generation: 7 });
    c.refused(stale, "stale_generation", { current: 1 });
    expect(() => c.refused(stale, "stale_generation", { current: 2 })).toThrow("claim by the worker: stale_generation with details.current: wanted 2, got 1");
    expect(() => c.refused(stale, "stale_generation", { other: 2 })).toThrow("wanted 2, got nothing");
  });

  test("a refusal that comes after its lease may have passed is not a failure", async () => {
    const { c } = await context();
    const { L, W } = c;
    const inTime = c.lease(300);
    const good = await c.send(L, c.envelope("message", W));
    const bad = await c.send(L, c.envelope("message", c.O), { note: "the last one" });
    expect(inTime(bad)).toBe(bad);
    await c.sleep(300);
    expect(inTime(good)).toBe(good);
    expect(() => inTime(bad)).toThrow(new NotChecked("not_reached", "message by the lead to the outsider (the last one): the answers took too long for a lease of 300 ms"));
  });

  test("arrivals waits for as many as are asked for, and not without end", async () => {
    const { c } = await context();
    const { L, W } = c;
    const send = async (n: number) => c.ok(await c.send(L, c.envelope("message", W, { n })));
    await send(1);
    await send(2);
    const later = c.sleep(250).then(() => send(3));
    const got = await c.arrivals(W, 2, ({ envelope }) => envelope.payload.n !== 2);
    expect(got.map(({ envelope }) => envelope.payload.n)).toEqual([1, 3]);
    await later;
    expect(await c.arrivals(W, 1, () => true, 200)).toEqual([]);
  });

  test("a value is compared without regard to the order of its members", async () => {
    const { c } = await context();
    c.equal({ a: 1, b: [2] }, { b: [2], a: 1 }, "x");
    expect(() => c.equal([1, 2], [2, 1], "x")).toThrow(new Failed("x: wanted [2,1], got [1,2]"));
    // Of two objects it names what differs.
    expect(() => c.equal({ a: 1, b: { d: 2, c: 1 } }, { b: { c: 1 }, a: 1 }, "x")).toThrow(new Failed("x, member b, member d: wanted nothing, got 2"));
    // A long list too, and it says no more than it must of the IDs.
    const long = Array.from({ length: 40 }, (_, i) => c.card(`card-${i}`));
    expect(() => c.equal(long.map((id, i) => (i === 20 ? "x" : id)), long, "the list")).toThrow(new Failed('the list, entry 21 (40 wanted, 40 there): wanted "card-20", got "x"'));
    expect(() => c.equal(long.slice(0, 30), long, "the list")).toThrow(new Failed('the list, entry 31 (40 wanted, 30 there): wanted "card-30", got nothing'));
    expect(() => c.equal([...long, "more"], long, "the list")).toThrow(new Failed('the list, entry 41 (40 wanted, 41 there): wanted nothing, got "more"'));
    expect(() => c.equal("\ud800", "\ud800", "x")).toThrow(Failed);
  });

  test("a value that is cut short has no part of a token", async () => {
    const { c } = await context();
    for (const at of [80, 90, 99]) {
      const e = await error(Promise.resolve().then(() => c.equal(`${"x".repeat(at)}${TOKENS.lead}`, "y", "the text")));
      expect(e.message).not.toContain(TOKENS.lead.slice(0, 3));
    }
  });

  test("the same call twice gives one receipt", async () => {
    const { c } = await context();
    const { L, W } = c;
    c.ok(await c.send(L, c.create("a")));
    const args = { message_id: c.mid(), card_id: c.card("a"), generation: 1 };
    const first = c.ok(await c.call(W, "claim", args));
    c.equal(c.ok(await c.call(W, "claim", args)), first, "the receipt");
    // Without a message ID of its own a call gets a new one.
    c.refused(await c.call(W, "claim", { card_id: c.card("a"), generation: 1 }), "stale_generation");
  });

  test("a read that the run needs and does not get is not a failure", async () => {
    const { c } = await context(refuses(({ tool }) => tool === "ack", "bad_request"));
    c.ok(await c.send(c.L, c.envelope("message", c.W)));
    const e = await error(c.drain(c.W));
    expect(e).toBeInstanceOf(NotChecked);
    expect(e.message).toBe("ack of the worker was refused: bad_request");
  });
});

describe.skipIf(!built)("the test home", () => {
  test("its faults change an answer and nothing else", async () => {
    const { c } = await context(accepts(({ by }) => by === "outsider"));
    const { L, W, O } = c;
    // Nothing to give yet.
    c.refused(await c.send(O, c.envelope("message", L)), "no_edge");
    const receipt = c.ok(await c.send(L, c.envelope("message", W)));
    c.equal(c.ok(await c.send(O, c.envelope("message", L))), receipt, "the last receipt");
    expect(await c.drain(L)).toEqual([]);
  });

  test("its wake stream, tool list and home record can be faulty", async () => {
    const home = await start({
      wake: (event) => [event, { ...event, seq: 99 }],
      list: (tools) => tools.filter((t) => t.name !== "link"),
      record: (text) => text.replace("since", "until"),
    });
    const lead = await home.as("lead");
    expect(await lead.takes("inbox", "wait_ms")).toBe(true);
    expect(await lead.takes("link", "card_id")).toBe(false);
    expect(await (await fetch(home.options().homeUrl)).text()).toContain('"until"');

    const url = home.options().wakeUrl!.href.replace("http:", "ws:");
    const ws = new WebSocket(`${url}/${IDS.worker}?v=1`, { headers: { Authorization: `Bearer ${TOKENS.worker}` } } as unknown as string[]);
    const frames: { t: string; event?: { seq: number } }[] = [];
    let sent: Promise<unknown> | undefined;
    const done = new Promise<void>((resolve, reject) => {
      ws.onmessage = (e) => {
        frames.push(JSON.parse(String(e.data)));
        if (frames.length === 1) sent = lead.call("send", { envelope: { v: 1, board: home.board, message_id: "m", recipient: IDS.worker, kind: "message", payload: {} } });
        if (frames.length === 3) resolve();
      };
      ws.onclose = (e) => reject(new Error(`closed ${e.code}`));
    });
    await done;
    await sent;
    ws.close();
    expect(frames.map((f) => [f.t, f.event?.seq])).toEqual([["hello", undefined], ["event", 1], ["event", 99]]);
  });

  test("the setup tokens do what item 1 needs", async () => {
    const home = await start();
    const status = async (url: URL, token: string, board: string) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: { board } } }),
      });
      return [response.status, (await response.text()).match(/"(?:error|agent)\\?":\\?"([^"\\]+)/)?.[1]];
    };
    const other = new URL(home.url.href.replace(home.board, home.otherBoard));
    expect(await status(home.url, TOKENS.restricted, home.board)).toEqual([200, IDS.worker]);
    expect(await status(home.url, TOKENS.restricted, home.otherBoard)).toEqual([200, "wrong_board"]);
    expect(await status(other, TOKENS.restricted, home.otherBoard)).toEqual([401, "unauthenticated"]);
    expect(await status(other, TOKENS.lead, home.otherBoard)).toEqual([200, IDS.lead]);
    expect(await status(home.url, TOKENS.badSubject, home.board)).toEqual([401, "unauthenticated"]);
    expect((await status(home.url, TOKENS.failing, home.board))[0]).toBe(503);
  });
});
