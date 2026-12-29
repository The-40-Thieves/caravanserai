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
    title: "The receipts of the run verify, from the first one on",
    spec: "8.5",
    async run(c) {
      const { L, W } = c;
      // Three in a row, so that there is a link to check.
      for (const n of [1, 2, 3]) c.ok(await c.send(L, c.envelope("message", W, { n })));
      await c.drain(W);
      const { key } = c.options;
      const segment = await verifySegment(c.seen.rows, key, c.board, c.net.signal);
      if (!segment.ok) throw new Failed(`check ${segment.check} of section 8.5: ${segment.message}`);
      // What an earlier run or the cleanup after it wrote need not be seen.
      const holes = segment.holes.filter(({ after }) => after >= c.seen.began).map(({ after, before }) => (before - after === 2 ? `${after + 1}` : `${after + 1} to ${before - 1}`));
      if (holes.length > 0) {
        throw new NotChecked("not_reached", `no agent saw the receipts with seq ${holes.slice(0, 5).join(", ")}${holes.length > 5 ? " and more" : ""}: the server left them out, or someone else is writing to this board. The others verify`);
      }
      // The first card of the run has it, when the board was new.
      if (segment.first !== 1) throw new NotChecked("needs_setup", "the receipts of the run verify, but the one with seq 1 is not among them: use a new board");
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
      const record = parse(text) as { home: string; since: number };
      // Then this is the home that created the board.
      const isFirst = c.seen.rows.some(({ receipt }) => (receipt as { seq: number }).seq === 1 && (receipt as { message_id: string }).message_id.startsWith(`${c.run}.`));
      if (isFirst) c.equal(record.since, 1, "since in the record of the home that wrote the first receipt of the board");
      if (home === undefined) throw new NotChecked("needs_setup", "the record verifies, but only a ticket names the address that it must have: give --ticket in place of --key");
      // Not compared with --url, as a server can have more addresses than its public one.
      if (record.home !== home) throw new NotChecked("needs_setup", `the record verifies, but the ticket names another address than its ${JSON.stringify(record.home)}. A ticket is only a hint: is it an old one?`);
    },
  },
} satisfies Record<string, CheckDef>;
