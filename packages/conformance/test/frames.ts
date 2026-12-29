// The checks on a federation frame (spec/v1.md section 12.5), written from
// the spec for spec/vectors/frames.json. No TypeScript host takes frames, so
// this is a helper of the tests and not a part of the package.

import { canonicalize, parsePlainWithin, type Value } from "@caravanserai/jcs";
import errorSchema from "../../../spec/schemas/error.schema.json";
import { checkResult } from "../src/schemas";
import { b64url, verifyHomeRecord, verifySig, type Verdict } from "../src/verify";

type Obj = Record<string, Value>;

/** A `forward` or `query` that this machine sent, with the trusted key of its board. */
interface Sent {
  type: "forward" | "query";
  to: string;
  id: string;
  board: string;
  board_key: string;
  tool?: string;
}

/** What the receiver of a frame knows. */
export interface Receiver {
  /** Its own machine key. */
  me: string;
  /** The endpoint ID of the connection that the frame came over. */
  connection: string;
  now: number;
  /** The `(from, id)` pairs that it took in the last 600 seconds. */
  seen?: { from: string; id: string }[];
  /** The one request that still waits for its reply. */
  sent?: Sent;
}

const MAX_BYTES = 393216;
const MAX_DEPTH = 37;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** The tools that write an envelope (section 11): they cross as a forward. */
const WRITES = ["send", "claim", "heartbeat", "transition", "link"];
const CODES: string[] = errorSchema.properties.error.enum;

const isObject = (v: Value | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const matches = (v: Value | undefined, form: RegExp): v is string => typeof v === "string" && form.test(v);
const isUlid = (v: Value | undefined) => matches(v, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const isAgent = (v: Value | undefined) => matches(v, /^[A-Za-z0-9._:/+-][A-Za-z0-9._:@/+-]{0,255}$/);
const isCard = (v: Value | undefined) => matches(v, /^[A-Za-z0-9._:-]{1,128}$/);
const isKeyId = (v: Value | undefined) => matches(v, /^ed25519:/) && b64url(v.slice(8), 32) !== undefined;
const isCount = (v: Value | undefined) => Number.isSafeInteger(v) && (v as number) >= 1;
/** Whether `v` has exactly these members. */
const has = (v: Obj, ...names: string[]) => Object.keys(v).length === names.length && names.every((name) => Object.hasOwn(v, name));

function isError(v: Value | undefined): boolean {
  if (!isObject(v) || !(has(v, "error", "message") || (has(v, "details", "error", "message") && isObject(v.details)))) return false;
  return CODES.includes(v.error as string) && typeof v.message === "string";
}

/** The `body` part of check 1. */
function isBody(type: Value | undefined, body: Obj): boolean {
  switch (type) {
    case "forward":
      return has(body, "agent", "envelope") && isAgent(body.agent) && isObject(body.envelope);
    case "result":
      if (!isUlid(body.re)) return false;
      return has(body, "error", "re") ? isError(body.error) : has(body, "re", "receipt") && isObject(body.receipt);
    case "answer":
      if (!isUlid(body.re)) return false;
      return has(body, "error", "re") ? isError(body.error) : has(body, "re", "result");
    case "query": {
      const { agent, tool, args } = body;
      if (tool === "home") return has(body, "tool");
      if (!has(body, "agent", "args", "tool") || !isAgent(agent)) return false;
      if (!matches(tool, /^[a-z0-9_]{1,64}$/) || WRITES.includes(tool)) return false;
      return isObject(args) && Object.values(args).every((v) => v === null || typeof v !== "object");
    }
    case "event": {
      // Section 9.3.
      const { card, ...rest } = body;
      if (!has(rest, "board", "dseq", "epoch", "kind", "recipient", "seq", "v") || body.v !== 1) return false;
      if (!isUlid(body.board) || !isUlid(body.epoch) || !isAgent(body.recipient) || typeof body.kind !== "string") return false;
      return isCount(body.dseq) && isCount(body.seq) && (card === undefined || isCard(card));
    }
    default:
      return false;
  }
}

/** Run the checks in the order of their numbers, and return the first that fails. */
export async function checkFrame(text: string, at: Receiver): Promise<Verdict> {
  const fail = (check: number, message: string): Verdict => ({ ok: false, check, message });

  let frame: Value;
  try {
    frame = parsePlainWithin(text, MAX_DEPTH);
  } catch (e) {
    return fail(1, String(e));
  }
  if (Buffer.byteLength(canonicalize(frame)) > MAX_BYTES) return fail(1, "size");
  if (!isObject(frame) || !has(frame, "board", "body", "from", "id", "sig", "to", "type", "v")) return fail(1, "members");
  const { sig, ...unsigned } = frame;
  const { v, type, from, to, board, id, body } = unsigned;
  if (v !== 1) return fail(1, "v");
  if (!isKeyId(from) || !isKeyId(to) || !isUlid(board) || !isUlid(id) || typeof sig !== "string") return fail(1, "shape");
  if (!isObject(body) || !isBody(type, body)) return fail(1, "type or body");

  if (from !== at.connection) return fail(2, "from is not the connection's endpoint");
  if (to !== at.me) return fail(3, "to is not this machine");
  if (!(await verifySig(from, `caravanserai/1 federation\n${canonicalize(unsigned)}`, sig))) return fail(4, "sig");
  const time = [...id.slice(0, 10)].reduce((t, c) => t * 32 + CROCKFORD.indexOf(c), 0);
  if (Math.abs(time - at.now) > 300_000) return fail(5, "id is not within 300 seconds");
  if (at.seen?.some((s) => s.from === from && s.id === id)) return fail(6, "(from, id) was seen");
  if (type === "forward" && (body.envelope as Obj).board !== board) return fail(7, "board is not the envelope's");
  if (type === "result" || type === "answer") {
    const { sent } = at;
    if (sent === undefined || type !== (sent.type === "forward" ? "result" : "answer")) return fail(8, "no request waits for this");
    if (from !== sent.to || body.re !== sent.id || board !== sent.board) return fail(8, "not the reply to this request");
    if (body.error === undefined && !(await isReply(body, sent))) return fail(8, "not what was asked, or not signed by the board");
  }
  if (type === "event" && body.board !== board) return fail(9, "board is not the event's");
  return { ok: true };
}

/** The part of check 8 about what a reply holds, if it holds no error. */
async function isReply(body: Obj, sent: Sent): Promise<boolean> {
  if (sent.type === "forward") {
    // Checks 1, 2 and 6 of section 8.5, for the one receipt.
    const { sig, ...receipt } = body.receipt as Obj;
    if (receipt.key !== sent.board_key || receipt.v !== 1 || receipt.board !== sent.board) return false;
    return verifySig(sent.board_key, `caravanserai/1 receipt\n${canonicalize(receipt)}`, sig);
  }
  if (sent.tool === "home") return (await verifyHomeRecord(canonicalize(body.result!), sent.board_key, sent.board)).ok;
  try {
    checkResult(sent.tool!, false, body.result);
    return true;
  } catch {
    return false;
  }
}
