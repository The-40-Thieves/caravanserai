// Items 1 to 3 of section 16: who the sender is, and which edges let it write.

import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { Agent, HttpRefusal, HttpTrouble, Seen, TROUBLE } from "../agent";
import { otherUrlOf } from "../args";
import { type CheckDef, type Ctx, WRITES } from "../context";
import type { Reply } from "../net";
import { Failed, NotChecked } from "../outcome";
import { claim, create, expiry, move, otherStatus } from "./steps";

/**
 * What the server answers to `whoami` with `token`, over HTTP. A request that
 * it refuses is the answer: some look at the token in the first one, others
 * only when a tool is called, and then a session has to be there.
 */
async function present(c: Ctx, token?: string): Promise<Reply> {
  const auth: Record<string, string> = token === undefined ? {} : { authorization: `Bearer ${token}` };
  const post = (message: object, headers?: object) => c.net.post(c.options.url, JSON.stringify({ jsonrpc: "2.0", ...message }), { ...auth, ...headers });
  const begun = await post({ id: "begin", method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "caravanserai-conformance", version: "1" } } });
  if (begun.status !== 200) return begun;
  const version = JSON.parse(begun.text).result?.protocolVersion;
  const session = { ...(begun.session !== undefined && { "mcp-session-id": begun.session }), ...(typeof version === "string" && { "mcp-protocol-version": version }) };
  const told = await post({ method: "notifications/initialized" }, session);
  if (told.status >= 400) return told;
  return post({ id: "whoami", method: "tools/call", params: { name: "whoami", arguments: { board: c.board } } }, session);
}

/** Whether `text` is the error object of section 10 for a token that is refused. */
function isUnauthenticated(text: string): boolean {
  try {
    return JSON.parse(text)?.error === "unauthenticated";
  } catch {
    return false;
  }
}

/** The token check must refuse `token`, before any tool runs. `what` says which token that is. */
async function denied(c: Ctx, what: string, token?: string): Promise<void> {
  const { status, text } = await present(c, token);
  const got = `a request with ${what}: wanted HTTP 401 with the error unauthenticated, got HTTP ${status}`;
  if (TROUBLE.includes(status)) throw new NotChecked("not_reached", got);
  // A tool that refuses is not enough: the token check has let the token through.
  if (status !== 401) throw new Failed(status === 200 ? `${got} from the tool whoami` : got);
  if (!isUnauthenticated(text)) throw new Failed(`${got} with another body`);
}

const needs = (what: string) => new NotChecked("needs_setup", `needs ${what} (see README.md)`);

export const identity = {
  "1.forged-sender": {
    item: 1,
    title: "A message in the name of another agent is refused",
    spec: "4 and 7 step 2",
    async run(c) {
      const { L, W, O } = c;
      const mark = await c.mark();
      const forged = [W, O].map((agent) => c.envelope("message", W, {}, { sender: agent.id }));
      for (const envelope of forged) c.refused(await c.send(L, envelope, { note: "with another sender" }), "sender_mismatch");
      await mark.nothingStored(forged.map(({ message_id }) => ({ by: L, message_id })));
    },
  },
  "1.board-sender": {
    item: 1,
    title: "A write in the name of the board is refused",
    spec: "4 and 7 step 2",
    async run(c) {
      const { L, W } = c;
      const mark = await c.mark([L, c.card("a")]);
      const forged = [c.envelope("message", W), c.create("a")];
      for (const envelope of forged) c.refused(await c.send(L, { ...envelope, sender: "@board" }, { note: "with the sender @board" }), "sender_mismatch");
      await mark.nothingStored(forged.map(({ message_id }) => ({ by: L, message_id })));
    },
  },
  "1.board-kinds": {
    item: 1,
    title: "The kinds that only the board writes are refused",
    spec: "4 and 7 step 2",
    async run(c) {
      const { L, O } = c;
      await create(c, L, "a");
      const { card } = await claim(c, L, "a", 1);
      const mark = await c.mark([L, c.card("a")]);
      const { sender: _, ...expire } = await expiry(c.board, c.card("a"), card.lease_epoch);
      const cascade = () => c.envelope("card.cascade", "@board", { cause: c.card("none"), reason: "prerequisite_failed" }, { card: { id: c.card("a") } });
      const own = [{ ...expire, message_id: c.mid() }, cascade(), { ...cascade(), sender: "@board" }];
      // The shape comes before the sender, so @board makes no difference.
      for (const envelope of [...own, expire, { ...expire, sender: "@board" }]) c.refused(await c.send(L, envelope as typeof expire), "bad_envelope");
      // The first of these has nothing wrong but its kind, or a refusal would not show that the kind is refused. A server that
      // took it would move the board away, so it comes from the agent without an edge. The others have the ID that the
      // board gives it, with a seq that is used.
      const away = c.envelope("board.move", "@board", { home: `https://board.invalid/boards/${c.board}` });
      const named = { ...away, message_id: "board.move.1" };
      for (const envelope of [away, named, { ...named, sender: "@board" }]) c.refused(await c.send(O, envelope), "bad_envelope");
      // The others have an ID that no agent may use.
      await mark.nothingStored([...own.map(({ message_id }) => ({ by: L, message_id })), { by: O, message_id: away.message_id }]);
      // The holder's write shows that the lease is still there. A heartbeat would not do: a host may refuse one that comes soon.
      c.ok(await move(c, L, "a", card, "submitted"));
    },
  },
  "1.no-token": {
    item: 1,
    title: "A request without a token is refused",
    spec: "7 step 1 and 10",
    run: (c) => denied(c, "no token"),
  },
  "1.unknown-token": {
    item: 1,
    title: "A token that nobody gave out is refused",
    spec: "7 step 1 and 10",
    run: (c) => denied(c, "a made-up token", `made-up-${crypto.randomUUID()}`),
  },
  "1.restricted": {
    item: 1,
    title: "A token for one board is refused on another",
    spec: "14 and 16 item 1",
    async run(c) {
      const { board, L, net } = c;
      const { url, otherBoard: other, tokens } = c.options;
      if (tokens.restricted === undefined || other === undefined) throw needs("restricted.token and --other-board");
      const otherUrl = otherUrlOf(url, board, other);
      const opened: Agent[] = [];
      /** An agent with a memory of its own: what another board answers is no part of this run. */
      const connect = async (at: URL, token: string): Promise<{ agent: Agent; refused?: HttpRefusal }> => {
        const agent = new Agent("worker", net, at, token, new Seen());
        opened.push(agent);
        try {
          await agent.connect();
          return { agent };
        } catch (e) {
          if (e instanceof HttpRefusal) return { agent, refused: e };
          throw e;
        }
      };
      /** Without this the refusals below could have another cause. */
      const control = async (at: URL, token: string, on: string, what: string) => {
        const { agent, refused } = await connect(at, token);
        const good = !refused && (await agent.call("whoami", { board: on }).then(
          ({ error }) => !error,
          (e) => {
            if (e instanceof HttpTrouble && e.status === 401) return false;
            throw e;
          },
        ));
        if (!good) throw new NotChecked("needs_setup", `${what}, and it is not`);
      };
      try {
        await control(otherUrl, tokens.lead, other, "the token of the lead must be good on --other-board");
        await control(url, tokens.restricted, board, "restricted.token must be good on the test board");

        const envelope = { v: 1, board: other, message_id: c.mid(), recipient: L.id, kind: "message", reply_to: c.mid(), payload: {} };
        const calls: [tool: string, args: object][] = [
          ["whoami", { board: other }],
          ["inbox", { board: other }],
          ["ready", { board: other }],
          ["list_cards", { board: other }],
          // No board can accept these, so they change nothing there even if the token gets through.
          ["get_card", { board: other, card_id: c.card("none") }],
          ["claim", { board: other, message_id: c.mid(), card_id: c.card("none"), generation: 1 }],
          ["heartbeat", { board: other, message_id: c.mid(), card_id: c.card("none"), lease_epoch: 1 }],
          ["transition", { board: other, message_id: c.mid(), card_id: c.card("none"), generation: 1, to: "canceled" }],
          ["link", { board: other, message_id: c.mid(), card_id: c.card("none"), generation: 1, prerequisite: c.card("none") }],
          ["ack", { board: other, epoch: "0".repeat(26), through: 0 }],
          ["send", { envelope }],
        ];
        for (const at of new Map([otherUrl, url].map((u) => [u.href, u])).values()) {
          const { agent, refused } = await connect(at, tokens.restricted);
          for (const [tool, args] of calls) {
            const { status, call, message = "" } = await agent.raw(tool, JSON.stringify(args));
            const got = call?.error ? call.out.error : call ? "an answer" : `HTTP ${status}`;
            const wrong = `${tool} on --other-board with restricted.token: wanted unauthenticated or wrong_board, got ${got}`;
            if (TROUBLE.includes(status)) throw new NotChecked("not_reached", wrong);
            // A tool that makes no envelope may have a board as a wrong argument like any other (section 11).
            const argument = got === "bad_request" && call?.out.details?.path === "board" && !WRITES.includes(tool);
            // Where the session was refused, a server may say only that there is none.
            const session = [401, 403].includes(refused?.status ?? 0) && [400, 404].includes(status);
            const out = call?.error ? argument || ["unauthenticated", "wrong_board"].includes(got) : (status === 401 && isUnauthenticated(message)) || status === 403 || session;
            if (!out) throw new Failed(wrong);
          }
        }
      } finally {
        for (const agent of opened) await agent.close();
      }
    },
  },
  "1.bad-subject": {
    item: 1,
    title: "A token whose subject is no agent ID is refused",
    spec: "2 and 14",
    async run(c) {
      const { badSubject } = c.options.tokens;
      if (badSubject === undefined) throw needs("bad-subject.token");
      await denied(c, "bad-subject.token", badSubject);
    },
  },
  "1.check-unavailable": {
    item: 1,
    title: "A token check that cannot decide gives HTTP 503",
    spec: "7 step 1 and 14",
    async run(c) {
      const { failing } = c.options.tokens;
      if (failing === undefined) throw needs("failing.token");
      const { status } = await present(c, failing);
      if (status !== 503) throw otherStatus(status, `a request with failing.token: wanted HTTP 503, got HTTP ${status}`, TROUBLE);
    },
  },

  "2.no-edge": {
    item: 2,
    title: "A write without an edge is refused",
    spec: "7 step 6",
    async run(c) {
      const { L, W, R, O } = c;
      const card_id = await create(c, L, "a");
      const mark = await c.mark([L, card_id], [O, c.card("x")]);
      const writes = [
        { by: O, envelope: c.envelope("message", L) },
        // The worker may message the lead, but not give it work.
        { by: W, envelope: c.envelope("assign", L) },
        // The lead may assign to the reviewer, which does not go the other way.
        { by: R, envelope: c.envelope("message", L) },
        { by: O, envelope: c.create("x") },
        { by: O, envelope: c.envelope("card.handoff", "@board", { to: O.id }, { card: { id: card_id, generation: 1 } }) },
      ];
      for (const { by, envelope } of writes) c.refused(await c.send(by, envelope), "no_edge");
      // The edge comes before every rule of the card.
      const calls: [tool: string, args: object][] = [
        ["claim", { generation: 1 }],
        ["heartbeat", { lease_epoch: 0 }],
        ["transition", { generation: 1, to: "canceled" }],
        ["link", { generation: 1, prerequisite: c.card("none") }],
      ];
      for (const [tool, args] of calls) c.refused(await c.call(O, tool, { card_id, ...args }), "no_edge");
      // This also has the worker's message to the lead, for which there is an edge.
      await mark.nothingStored(writes.map(({ by, envelope }) => ({ by, message_id: envelope.message_id })));
    },
  },
  "2.no-reach": {
    item: 2,
    title: "A path through other agents is no edge",
    spec: "7 step 6",
    async run(c) {
      const { L, W, R } = c;
      c.ok(await c.send(L, c.envelope("message", W)));
      c.ok(await c.send(W, c.envelope("message", R)));
      c.refused(await c.send(L, c.envelope("message", R)), "no_edge");
      // An edge for one kind is none for another.
      c.ok(await c.send(L, c.envelope("assign", R)));
      c.refused(await c.send(L, c.envelope("message", R)), "no_edge");
    },
  },
  "2.implied": {
    item: 2,
    title: "An edge to assign lets the reply and the cancel through",
    spec: "5.4",
    async run(c) {
      const { L, W, R } = c;
      const work = c.envelope("assign", W);
      c.ok(await c.send(L, work));
      for (const _ of [1, 2]) c.ok(await c.send(W, c.envelope("progress", L, {}, { reply_to: work.message_id })));
      c.ok(await c.send(W, c.envelope("result", L, { status: "completed" }, { reply_to: work.message_id })));
      const review = c.envelope("assign", R);
      c.ok(await c.send(L, review));
      c.ok(await c.send(L, c.envelope("cancel", R, { target: review.message_id })));
      c.ok(await c.send(R, c.envelope("result", L, { status: "canceled" }, { reply_to: review.message_id })));
    },
  },
  "2.one-way": {
    item: 2,
    title: "Those edges go one way only",
    spec: "5.4 and 7 step 6",
    async run(c) {
      const { L, W, O } = c;
      const work = c.envelope("assign", W);
      c.ok(await c.send(L, work));
      const reply = { reply_to: work.message_id };
      const cancel = { target: work.message_id };
      c.refused(await c.send(L, c.envelope("progress", W, {}, reply)), "no_edge");
      c.refused(await c.send(L, c.envelope("result", W, { status: "completed" }, reply)), "no_edge");
      c.refused(await c.send(W, c.envelope("cancel", L, cancel)), "no_edge");
      c.refused(await c.send(O, c.envelope("result", L, { status: "completed" }, reply)), "no_edge");
      c.refused(await c.send(O, c.envelope("cancel", W, cancel)), "no_edge");
    },
  },

  "3.owner": {
    item: 3,
    title: "Naming another owner needs an edge",
    spec: "6.4",
    async run(c) {
      const { L, W, R } = c;
      const mark = await c.mark([L, c.card("a")]);
      const wrong = c.create("a", { owner: L.id });
      c.refused(await c.send(R, wrong), "no_edge", { agent: L.id });
      await mark.nothingStored([{ by: R, message_id: wrong.message_id }]);
      c.ok(await c.send(R, c.create("b", { owner: R.id })));
      c.ok(await c.send(L, c.create("c", { owner: W.id })));
    },
  },
  "3.reviewer": {
    item: 3,
    title: "Naming a reviewer needs an edge",
    spec: "6.4",
    async run(c) {
      const { L, W, R, O } = c;
      const mark = await c.mark([W, c.card("a")], [W, c.card("b")]);
      // One name without an edge is enough.
      const [a, b] = [c.create("a", { reviewer: W.id }), c.create("b", { owner: W.id, reviewer: O.id })];
      c.refused(await c.send(R, a), "no_edge", { agent: W.id });
      c.refused(await c.send(L, b), "no_edge", { agent: O.id });
      await mark.nothingStored([{ by: R, message_id: a.message_id }, { by: L, message_id: b.message_id }]);
      c.ok(await c.send(L, c.create("c", { reviewer: R.id })));
    },
  },
  "3.handoff": {
    item: 3,
    title: "Handing a card to an agent needs an edge",
    spec: "6.4",
    async run(c) {
      const { L, W, R } = c;
      const id = await create(c, W, "a");
      const handoff = (to: Agent) => c.envelope("card.handoff", "@board", { to: to.id }, { card: { id, generation: 1 } });
      const mark = await c.mark([W, id]);
      const wrong = handoff(R);
      c.refused(await c.send(W, wrong), "no_edge", { agent: R.id });
      await mark.nothingStored([{ by: W, message_id: wrong.message_id }]);
      c.ok(await c.send(W, handoff(L)));
    },
  },
} satisfies Record<string, CheckDef>;
