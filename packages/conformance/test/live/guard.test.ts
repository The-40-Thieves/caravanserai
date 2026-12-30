// The live run stops before it writes to a board that is not for testing
// (src/live/run.ts).

import { createSealKey } from "@caravanserai/core/seal";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Agent } from "../../src/live/agent";
import { exitCode, type Report } from "../../src/live/report";
import { type RunOptions, runLive } from "../../src/live/run";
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

/** Run one check, and everything that a run does around it. */
async function run(home: LiveHome, more?: Partial<RunOptions>): Promise<{ report: Report; said: string[] }> {
  const said: string[] = [];
  const report = await runLive(home.options({ only: ["2.no-edge"], say: (line) => void said.push(line), ...more }));
  return { report, said };
}

/** The ID of an earlier run. */
const OLD = "cvlive.earlierrun";
const message = (home: LiveHome, message_id: string, recipient: string, more: object = {}) => ({ v: 1, board: home.board, message_id, recipient, kind: "message", payload: {}, ...more });
const create = (home: LiveHome, id: string, payload: object = {}) => ({ v: 1, board: home.board, message_id: id.startsWith(OLD) ? `${id}.create` : `create-${id}`, recipient: "@board", kind: "card.create", card: { id }, payload: { title: id, ...payload } });
/** Call a tool, which must accept it. */
async function good(agent: Agent, tool: string, args: Record<string, unknown>) {
  const { error, out } = await agent.call(tool, args);
  if (error) throw new Error(JSON.stringify(out));
  return out;
}
const send = (agent: Agent, envelope: object) => good(agent, "send", { envelope });

/** Assert that the run ended as `reason` says, and wrote `written` receipts. */
async function stops(home: LiveHome, reason: RegExp, { written = 0, ...more }: Partial<RunOptions> & { written?: number } = {}) {
  const before = home.receipts().length;
  const { report, said } = await run(home, more);
  expect(report.run.ended).toMatch(reason);
  expect(report.run.complete).toBe(false);
  expect(exitCode(report)).toBe(2);
  expect(report.counts).toEqual({ passed: 0, failed: 0, not_checked: 27 });
  expect(home.receipts().length - before).toBe(written);
  return { report, said };
}

describe.skipIf(!built)("the guard", () => {
  test("a fresh board is good, and so is a second run on it", async () => {
    const home = await start();
    for (const _ of [1, 2]) {
      const { report } = await run(home);
      expect(report.run.ended).toBeNull();
      expect(report.items[1]!.checks[0]!.status).toBe("passed");
      expect(report.written.cards_left_open).toBe(0);
    }
  });

  test("a message that this command did not send stops the run before the first write, and its text is not printed", async () => {
    const home = await start();
    await send(await home.as("lead"), message(home, "private-id", IDS.worker, { payload: { text: "private text" } }));
    const { report, said } = await stops(home, /has 1 messages or cards that are not from this command/);
    expect(JSON.stringify(report) + said.join("\n")).not.toMatch(/private/);
  });

  test("so does a card", async () => {
    const home = await start();
    // The lead, its reviewer and the worker, who may claim it, all see this one card.
    await send(await home.as("lead"), create(home, "private-card", { reviewer: IDS.reviewer }));
    const reviewer = await home.as("reviewer");
    const { items, epoch } = await good(reviewer, "inbox", { board: home.board });
    await good(reviewer, "ack", { board: home.board, epoch, through: items[0].dseq });
    const { report, said } = await stops(home, /has 1 messages or cards/);
    expect(JSON.stringify(report) + said.join("\n")).not.toMatch(/private/);
  });

  test("what an earlier run left does not", async () => {
    const home = await start();
    const { board } = home;
    const lead = await home.as("lead");
    const worker = await home.as("worker");
    await send(lead, create(home, `${OLD}.0.marker`));
    await good(lead, "transition", { board, message_id: `${OLD}.good`, card_id: `${OLD}.0.marker`, generation: 1, to: "rejected" });
    await send(lead, create(home, `${OLD}.open`));
    // One whose lease passes: the board tells the lead and the worker.
    await send(lead, create(home, `${OLD}.lease`));
    await good(worker, "claim", { board, message_id: `${OLD}.claim`, card_id: `${OLD}.lease`, generation: 1, lease_ms: 1000 });
    // One that a cascade cancels.
    await send(lead, create(home, `${OLD}.root`));
    await send(lead, create(home, `${OLD}.dependent`, { prerequisites: [{ card: `${OLD}.root`, on_failure: "cancel" }] }));
    await good(lead, "transition", { board, message_id: `${OLD}.cancel`, card_id: `${OLD}.root`, generation: 1, to: "canceled" });
    // One that the worker holds and owns, with a lease that outlives the test.
    await send(worker, create(home, `${OLD}.held`));
    await good(worker, "claim", { board, message_id: `${OLD}.claim2`, card_id: `${OLD}.held`, generation: 1 });
    await Bun.sleep(1_300);
    const kinds = (await good(lead, "inbox", { board })).items.map((i: { envelope: { kind: string } }) => i.envelope.kind);
    expect(kinds).toContain("card.expire");
    expect(kinds).toContain("card.cascade");

    const { report } = await run(home);
    expect(report.run.ended).toBeNull();
    expect(report.items[1]!.checks[0]!.status).toBe("passed");
    for (const agent of [lead, worker]) {
      expect((await good(agent, "inbox", { board })).items).toEqual([]);
      const { cards } = await good(agent, "list_cards", { board });
      expect(cards.filter((c: { state: string }) => c.state !== "canceled" && c.state !== "rejected")).toEqual([]);
    }
  });

  test("another run on the same board stops this one, and is not taken for a fault of the server", async () => {
    const OTHER = "cvlive.anotherrun";
    // It begins when the guard has looked, or in the middle of a check: with a card, or with a message.
    const writes = async (when: (call: ToolCall) => boolean, write: (home: LiveHome, lead: Agent) => Promise<unknown>) => {
      let once = false;
      const home = await start({
        async answer(real, call) {
          if (when(call) && !once) {
            once = true;
            await write(home, await home.as("lead"));
          }
          return real;
        },
      });
      return home;
    };
    const isCheck = ({ by, tool }: ToolCall) => by === "outsider" && tool === "send";
    const card = await writes(isCheck, (home, lead) => send(lead, create(home, `${OTHER}.a`)));
    const mail = await writes(isCheck, (home, lead) => send(lead, message(home, `${OTHER}.m`, IDS.worker)));
    for (const home of [card, mail]) {
      const { report } = await run(home);
      expect(report.run.ended).toStartWith("another run of this command is using this board");
      expect(report.counts.failed).toBe(0);
      expect(exitCode(report)).toBe(2);
    }
    // The other run still finds its message.
    expect((await good(await mail.as("worker"), "inbox", { board: mail.board })).items[0].envelope.message_id).toBe(`${OTHER}.m`);

    let asked = 0;
    const early = await writes(({ by, tool }) => by === "outsider" && tool === "list_cards" && ++asked === 1, (home, lead) => send(lead, create(home, `${OTHER}.b`)));
    const lead = await early.as("lead");
    await send(lead, create(early, `${OTHER}.0.marker`));
    await good(lead, "transition", { board: early.board, message_id: `${OTHER}.good`, card_id: `${OTHER}.0.marker`, generation: 1, to: "rejected" });
    await send(lead, create(early, `${OTHER}.a`));
    await stops(early, /^another run of this command/, { written: 1 });
  });

  test("a run that broke off at its first card does not spoil a good board", async () => {
    const { board, ...home } = await start();
    const lead = await home.as("lead");
    // It never heard of its first receipt, or could not end the card.
    for (const to of [undefined, "canceled"]) {
      const fresh = await start();
      const by = await fresh.as("lead");
      await send(by, { ...create(fresh, `${OLD}.0.marker`), message_id: `${OLD}.0.marker`, payload: { title: "Conformance run" } });
      if (to) await good(by, "transition", { board: fresh.board, message_id: `${OLD}.end`, card_id: `${OLD}.0.marker`, generation: 1, to });
      const { report } = await run(fresh);
      expect(report.run.ended).toBeNull();
      const { cards } = await good(by, "list_cards", { board: fresh.board });
      expect(cards.filter((c: { state: string }) => c.state === "open")).toEqual([]);
    }
    // On a board with other receipts it is no proof, and is canceled all the same.
    await send(lead, message({ ...home, board }, `${OLD}.m`, IDS.worker));
    await send(lead, { ...create({ ...home, board }, `${OLD}.0.marker`), message_id: `${OLD}.0.marker`, payload: { title: "Conformance run" } });
    await stops({ ...home, board }, /^this board has other receipts/, { written: 3 });
    const { cards } = await good(lead, "list_cards", { board });
    expect(cards.map((c: { state: string }) => c.state)).toEqual(["canceled", "canceled"]);
  });

  test("a run whose first card was made, but not answered, leaves the board good", async () => {
    let lost = false;
    const home = await start({
      async answer(real, { by, tool }) {
        if (by === "lead" && tool === "send" && !lost) {
          lost = true;
          await Bun.sleep(6_000);
        }
        return real;
      },
    });
    const { report } = await run(home, { limits: { callMs: 5_000 } });
    expect(report.run.ended).toMatch(/no answer in 5 s/);
    expect(report.written.cards_left_open).toBe(0);
    expect((await run(home)).report.run.ended).toBeNull();
  });

  test("of two runs at once neither blames the server", async () => {
    // Checks with messages, with cards, and with a look at the seq of each receipt.
    const only: RunOptions["only"] = ["2.no-edge", "2.no-reach", "3.owner", "3.reviewer", "23.hidden", "26.same-cards"];
    for (const used of [false, true]) {
      for (const ms of [0, 40, 150, 400, 900]) {
        const home = await start();
        if (used) expect((await run(home)).report.run.ended).toBeNull();
        const both = await Promise.all([run(home, { only }), Bun.sleep(ms).then(() => run(home, { only }))]);
        const failed = both.flatMap(({ report }) => report.items.flatMap((i) => i.checks.filter((c) => c.status === "failed")));
        expect({ used, ms, failed }).toEqual({ used, ms, failed: [] });
        const ended = both.map(({ report }) => report.run.ended).filter((why) => why !== null);
        expect({ used, ms, ended }).toEqual({ used, ms, ended: ended.map(() => "another run of this command is using this board. Run one at a time") });
        expect(both.map(({ report }) => report.written.cards_left_open)).toEqual([0, 0]);
        // And neither spoils the board for the next one.
        expect((await run(home)).report.run.ended).toBeNull();
      }
    }
  });

  test("two tokens for one agent", async () => {
    const home = await start();
    await stops(home, /four different agents/, { tokens: { ...TOKENS, reviewer: TOKENS.restricted } });
  });

  test("a token that is refused is named by its role", async () => {
    const home = await start();
    const { report } = await stops(home, /^the token of the reviewer was refused \(HTTP 401\)$/, { tokens: { ...TOKENS, reviewer: "made-up" } });
    expect(report.run.id).toBeNull();
  });

  test("a missing row and an extra row are named", async () => {
    const extra = { subject: IDS.reviewer, action: "send:message", resource: IDS.lead };
    const home = await start({ edges: (rows) => [...rows.filter((r) => !(r.subject === IDS.lead && r.action === "send:card.claim")), extra] });
    const { said } = await stops(home, /whoami does not list the edges/);
    expect(said.filter((l) => /^(missing|extra)/.test(l))).toEqual(["missing: cv-lead send:card.claim @board", "extra: cv-reviewer send:message cv-lead"]);
    // The operator may know better.
    const { report } = await run(home, { policyIsSet: true });
    expect(report.run.ended).toBeNull();
    expect(report.items[1]!.checks[0]!.status).toBe("failed");
  });

  test("--policy-is-set goes on, and does not blame the server for the rows", async () => {
    const home = await start({ edges: (rows) => [...rows, { subject: IDS.reviewer, action: "send:message", resource: IDS.lead }] });
    const { report } = await run(home, { only: ["25.own-rows"], policyIsSet: true });
    expect(report.run.ended).toBeNull();
    expect(report.items[24]).toMatchObject({ status: "not_checked", checks: [{ id: "25.own-rows", status: "not_checked", kind: "needs_setup", reason: expect.stringMatching(/^the edges of the reviewer: whoami has send:message cv-lead, which is not in the policy/) }, {}, {}] });

    // A policy that has no * is as good, but shows less.
    const named = await start({ edges: (rows) => rows.flatMap((r) => (r.resource === "*" ? [IDS.lead, IDS.reviewer].map((resource) => ({ ...r, resource })) : [r])) });
    expect((await run(named, { only: ["25.own-rows"] })).report.items[24]!.checks[0]).toMatchObject({ status: "not_checked", kind: "needs_setup", reason: expect.stringContaining("in place of the *") });
  });

  test("a whoami that changes its rows after the guard has read them fails", async () => {
    let asked = 0;
    const home = await start({ answer: (real, { by, tool }) => (by === "worker" && tool === "whoami" && ++asked > 1 ? { ...real, out: { ...real.out, edges: real.out.edges.slice(1) } } : real) });
    const { report } = await run(home, { only: ["25.own-rows"] });
    expect(report.items[24]!.checks[0]).toMatchObject({ status: "failed", reason: expect.stringMatching(/^the edges of the worker: whoami lacks/) });
  });

  test("a row that makes no difference to a check does not fail it with --policy-is-set", async () => {
    const home = await start({ edges: (rows) => [...rows, { subject: IDS.lead, action: "send:message", resource: "someone-else" }] });
    await stops(home, /whoami does not list the edges/);
    expect((await run(home, { policyIsSet: true })).report.items[1]!.checks[0]!.status).toBe("passed");
  });

  test("agents that have read mail on a board without an earlier run", async () => {
    const home = await start();
    const { board } = home;
    await send(await home.as("lead"), message(home, "m", IDS.worker));
    const worker = await home.as("worker");
    const { epoch } = await good(worker, "inbox", { board });
    await good(worker, "ack", { board, epoch, through: 1 });
    await stops(home, /have read mail on this board/);
  });

  test("a board with other receipts that nobody can see gets one card, and no more", async () => {
    // Neither sender nor recipient is an agent of the run.
    const home = await start({ edges: (rows) => [...rows, { subject: "x", action: "send:message", resource: "y" }] });
    const sent = await home.host.send("x", message(home, "m", "y"));
    expect(JSON.stringify(sent)).toContain('"seq":1');
    const { report } = await stops(home, /^this board has other receipts/, { written: 2 });
    expect(report.written).toEqual({ receipts: 2, cards: 1, cards_left_open: 0 });
    const { cards } = await good(await home.as("lead"), "list_cards", { board: home.board });
    expect(cards).toMatchObject([{ id: `${report.run.id}.0.marker`, state: "canceled" }]);
    // The card of the first run does not make it a test board.
    await stops(home, /^this board has other receipts/, { written: 2 });
  });

  test("so does a board with another key than the one that was given", async () => {
    const home = await start();
    const { key } = await start();
    await stops(home, /^the key of the board is another one than --key or --ticket gives$/, { written: 2, key });
    // That was a wrong argument, and the board is good.
    expect((await run(home)).report.run.ended).toBeNull();
  });

  test("a message or a card whose ID only looks like one of this command", async () => {
    const home = await start();
    const lead = await home.as("lead");
    await send(lead, message(home, "cvlive.mine", IDS.worker));
    await send(lead, create(home, "cvlive.mine.2", { reviewer: IDS.reviewer }));
    // A foreign message about a card of this command.
    await send(lead, create(home, `${OLD}.a`));
    await send(lead, message(home, "theirs", IDS.worker, { card: { id: `${OLD}.a` } }));
    // The two messages, the card, and what tells its reviewer of the card.
    await stops(home, /has 4 messages or cards/);
  });

  test("a foreign message on the second page of an inbox is not acknowledged", async () => {
    // Pages of one delivery: a server may stop a page early.
    const home = await start({ request: (call) => (call.tool === "inbox" ? { ...call, args: { ...call.args, limit: 1 } } : call) });
    const lead = await home.as("lead");
    await send(lead, create(home, `${OLD}.0.marker`));
    await good(lead, "transition", { board: home.board, message_id: `${OLD}.good`, card_id: `${OLD}.0.marker`, generation: 1, to: "rejected" });
    await send(lead, message(home, `${OLD}.m1`, IDS.worker));
    await send(lead, message(home, "foreign", IDS.worker));
    await stops(home, /the inbox of the worker has mail that is not from this command/, { written: 2 });
    const page = await good(await home.as("worker"), "inbox", { board: home.board });
    expect(page.cursor).toBe(1);
    expect(page.items[0].envelope.message_id).toBe("foreign");
  });

  test("a foreign message in the middle of a check ends the run there", async () => {
    let once = false;
    const home = await start({
      async answer(real, { by, tool }) {
        if (by === "outsider" && tool === "send" && !once) {
          once = true;
          await send(await home.as("lead"), message(home, "foreign", IDS.worker));
        }
        return real;
      },
    });
    const { report } = await run(home, { only: ["2.no-edge", "3.owner"] });
    const why = "the inbox of the worker has mail that is not from this command (1 on one page). Someone else uses this board";
    expect(report.run.ended).toBe(why);
    expect(exitCode(report)).toBe(2);
    const parts = [1, 2].map((item) => report.items[item]!.checks[0]!);
    expect(parts).toMatchObject(parts.map(() => ({ status: "not_checked", kind: "not_reached", reason: why })));
    // The second one has not begun.
    expect(parts.map(({ ms }) => ms !== undefined)).toEqual([true, false]);
    expect(JSON.stringify(home.receipts())).not.toContain(".3.owner.");
    // The message stays unread.
    expect((await good(await home.as("worker"), "inbox", { board: home.board })).items.map((i: { envelope: { message_id: string } }) => i.envelope.message_id)).toContain("foreign");
  });

  test("the wrong board ID", async () => {
    const home = await start();
    // The endpoint is for the other board.
    await stops(home, /^whoami of the lead was refused: wrong_board/, { board: home.otherBoard });
    // And one that says it is another board than the one asked for.
    const liar = await start({ answer: (real, { tool }) => (tool === "whoami" ? { ...real, out: { ...real.out, board: home.board } } : real) });
    await stops(liar, /another board than --test-board/);
  });

  test("a moved board", async () => {
    const home = await start();
    await home.host.move(home.board, `https://next.example/boards/${home.board}`, (await createSealKey()).publicKey);
    await stops(home, /^this board has moved/);
  });

  test("a server that lets an agent move the board fails for that, and the run ends", async () => {
    const home = await start({
      async answer(real, { args }, { receipts }) {
        if (args.envelope?.kind !== "board.move") return real;
        await home.host.move(home.board, `https://next.example/boards/${home.board}`, (await createSealKey()).publicKey);
        return { error: false, out: receipts.at(-1)! };
      },
    });
    const { report } = await run(home, { only: ["1.board-kinds", "2.no-edge"] });
    expect(report.items[0]!.checks.find(({ id }) => id === "1.board-kinds")).toMatchObject({ status: "failed", reason: expect.stringMatching(/^board\.move by the \w+: wanted bad_envelope, got a receipt/) });
    expect(report.run.ended).toBe("this board has moved");
    expect(report.items[1]!.checks[0]).toMatchObject({ status: "not_checked", kind: "not_reached" });
    expect(exitCode(report)).toBe(1);
  });

  test("a board that moves during the run ends it, and that is no fault of the server", async () => {
    // The answer of a tool, and the one that a host may give before it reads the call (section 15.5).
    for (const http of [false, true]) {
      let gone = false;
      const home = await start({
        // In the middle of the first of two checks.
        async answer(real, { by, tool }) {
          if (by === "outsider" && tool === "send" && !gone) {
            gone = true;
            await home.host.move(home.board, `https://next.example/boards/${home.board}`, (await createSealKey()).publicKey);
            // This call was before that, and the next one is not.
            return { error: true, out: { error: "no_edge", message: "no", details: { retry: "no" } } };
          }
          return real;
        },
        http: () => (http && gone ? Response.json({ error: "moved", message: "gone", details: { retry: "no" } }, { status: 409 }) : undefined),
      });
      const { report } = await run(home, { only: ["2.no-edge", "3.owner"] });
      expect(report.run.ended).toBe("this board has moved");
      expect(report.counts.failed).toBe(0);
      expect(exitCode(report)).toBe(2);
      expect(report.items[2]!.checks[0]).toMatchObject({ status: "not_checked", kind: "not_reached", reason: "this board has moved" });
    }
  });
});
