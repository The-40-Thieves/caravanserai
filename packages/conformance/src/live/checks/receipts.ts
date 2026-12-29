// Items 14, 17 and 21 of section 16: what the board signs, and the canonical
// bytes that every hash is made of.

import { parse, type Value } from "@caravanserai/jcs";
import { H, verifyHomeRecord } from "../../verify";
import { NO_ANSWER, TROUBLE } from "../agent";
import { verifySegment } from "../chain";
import type { CheckDef, Ctx, Envelope } from "../context";
import { Failed, NotChecked } from "../outcome";

/** `envelope` as JSON text, with `payload` as it is: JSON.stringify would not write these bytes. */
const textOf = (envelope: Envelope, payload: string): string => JSON.stringify({ ...envelope, payload: 0 }).replace('"payload":0', () => `"payload":${payload}`);

/** The arguments of `send` for an envelope that is text. */
const argsOf = (envelope: string): string => `{"envelope":${envelope}}`;

/** Fails, or could not tell when the server is in trouble. */
const otherStatus = (status: number, text: string, trouble = NO_ANSWER): Error => (trouble.includes(status) ? new NotChecked("not_reached", text) : new Failed(text));

export const receipts = {
  "14.segment": {
    item: 14,
    title: "The receipts that the run has seen verify",
    spec: "8.5",
    async run(c) {
      const { L, W } = c;
      // Three in a row, so that there is a link to check.
      for (const n of [1, 2, 3]) c.ok(await c.send(L, c.envelope("message", W, { n })));
      await c.drain(W);
      const { key } = c.options;
      const segment = await verifySegment(c.seen.rows, key, c.board);
      if (!segment.ok) throw new Failed(`check ${segment.check} of section 8.5: ${segment.message}`);
      if (segment.links === 0) throw new Failed("no two of the receipts have seqs that touch, also not those of three writes in a row: someone else is writing to this board");
    },
  },
  "14.start": {
    item: 14,
    title: "The chain begins with the first receipt",
    spec: "8.5 check 3",
    async run(c) {
      // The marker card has it, when the board was new.
      const first = c.seen.rows.map((row) => row.receipt as Record<string, Value>).find(({ seq }) => seq === 1);
      if (first === undefined) throw new NotChecked("needs_setup", "seq 1 was not seen: use a new board");
      c.equal(first.prev, `sha256:${"0".repeat(64)}`, "prev of the receipt with seq 1");
    },
  },

  "17.hash": {
    item: 17,
    title: "The envelope hash is that of the canonical bytes",
    spec: "3.1, 3.3 and 8.1",
    async run(c) {
      const { L, W } = c;
      // The first name sorts after the second by UTF-16, and before it by code point.
      const text = textOf(c.envelope("message", W), String.raw`{"\ue000":-0,"\ud83d\ude00":5e-324,"n":1.0e2}`);
      const { call, status } = await c.raw(L, "send", argsOf(text), "with names and numbers that need care");
      if (!call) throw otherStatus(status, `send by the lead: wanted a receipt, got HTTP ${status} without a tool result`);
      const receipt = c.ok(call);
      const stored = { ...(parse(text) as Record<string, Value>), sender: L.id };
      c.equal(receipt.envelope, await H(stored), "the envelope hash in the receipt");
      const items = await c.drain(W);
      c.equal(items.map(({ envelope }) => envelope), [stored], "the envelope in the inbox of the worker");
    },
  },
  "17.refused": {
    item: 17,
    title: "A lone surrogate and an integer out of range are refused",
    spec: "3.1 and 3.2",
    async run(c) {
      const { L, W } = c;
      const mark = await c.mark();
      const send = async (payload: string, note: string) => {
        const envelope = c.envelope("message", W);
        return { envelope, ...(await c.raw(L, "send", argsOf(textOf(envelope, payload)), note)) };
      };
      const surrogate = await send(String.raw`{"text":"\ud800"}`, "with a lone surrogate");
      if (surrogate.call) c.refused(surrogate.call, "not_plain_json");
      // It may also be the parser before the tool that refuses it, with HTTP or with JSON-RPC.
      else if (surrogate.status !== 200 && (surrogate.status < 400 || surrogate.status >= 500 || NO_ANSWER.includes(surrogate.status))) throw otherStatus(surrogate.status, `send by the lead (with a lone surrogate): wanted a refusal, got HTTP ${surrogate.status}`);
      const large = await send('{"n":1e21}', "with 1e21");
      if (!large.call) throw otherStatus(large.status, `send by the lead (with 1e21): wanted not_plain_json, got HTTP ${large.status} without a tool result`);
      c.refused(large.call, "not_plain_json");
      await mark.nothingStored([surrogate, large].map(({ envelope: { message_id } }) => ({ by: L, message_id })));
    },
  },
  "17.duplicate": {
    item: 17,
    title: "A member name twice in raw text is refused",
    spec: "3.1 and 3.2",
    async run(c) {
      const { L, W } = c;
      const send = (envelope: string, note: string) => c.raw(L, "send", argsOf(JSON.stringify(envelope)), note);
      // Without this a server that takes no text at all would pass.
      const control = await send(textOf(c.envelope("message", W), '{"a":1}'), "an envelope as text");
      if (!control.call && NO_ANSWER.includes(control.status)) throw new NotChecked("not_reached", `send by the lead (an envelope as text): HTTP ${control.status}`);
      if (!control.call || control.call.error) throw new NotChecked("not_offered", "this server takes no envelope as text");
      const mark = await c.mark();
      const envelope = c.envelope("message", W);
      const { call, status } = await send(textOf(envelope, '{"a":1,"a":2}'), "with a name twice");
      if (!call) throw otherStatus(status, `send by the lead (with a name twice): wanted not_plain_json, got HTTP ${status} without a tool result`);
      c.refused(call, "not_plain_json");
      await mark.nothingStored([{ by: L, message_id: envelope.message_id }]);
    },
  },

  "21.record": {
    item: 21,
    title: "The home record verifies against the board key",
    spec: "12.3",
    async run(c) {
      const { homeUrl, home, key } = c.options;
      const { status, text } = await c.net.get(homeUrl);
      if (status === 404) throw new NotChecked("not_offered", `there is no home record at ${homeUrl.pathname}: give --home-url`);
      if (status !== 200) throw otherStatus(status, `the home record without a token: wanted HTTP 200, got HTTP ${status}`, TROUBLE);
      const verdict = await verifyHomeRecord(text, key, c.board);
      if (!verdict.ok) throw new Failed(`the home record does not verify: ${verdict.message}`);
      if (home === undefined) throw new NotChecked("needs_setup", "the record verifies, but only a ticket names the address that it must have: give --ticket in place of --key");
      // Not compared with --url, as a server can have more addresses than its public one.
      c.equal((parse(text) as { home: string }).home, home, "home in the home record");
    },
  },
} satisfies Record<string, CheckDef>;
