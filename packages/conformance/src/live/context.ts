// What a check of the live run works with: four agents, fresh IDs, and
// assertions that say what the server did in place of what the spec asks.

import { canonicalize, type Value } from "@caravanserai/jcs";
import { Agent, type Call, type CallOptions, type Out, type Role, type Seen } from "./agent";
import type { Net } from "./net";
import { Failed, NotChecked, Stop } from "./outcome";
import type { RunOptions } from "./run";

export interface CheckDef {
  item: number;
  title: string;
  /** The sections of spec/v1.md that it goes by. A failure names them. */
  spec: string;
  /** Returns when the server has passed. See outcome.ts for the other ways to end. */
  run(c: Ctx): Promise<void>;
}

/** An envelope as an agent sends it, or a wrong one. */
export type Envelope = Record<string, unknown> & { message_id: string };

/** One delivery of an inbox page. */
export interface Item {
  dseq: number;
  envelope: Out;
  receipt: Out;
}

export interface CtxCallOptions extends CallOptions {
  /** What is special about the call. A failure names it. */
  note?: string;
}

/** The start of every message and card ID of this command, in any run. The ten characters of the run follow. */
export const PREFIX = "cvlive.";
const OWN = /^cvlive\.[a-z2-7]{10}\./;

/** Whether an ID is one of this command, of this run or another one. */
export const isOwnId = (id: unknown): boolean => typeof id === "string" && OWN.test(id);

/** Whether this command made the delivery. The board's own envelopes have a message ID of its making, so there the card decides. */
export const isOwn = ({ envelope }: Item): boolean => isOwnId(envelope.sender === "@board" ? envelope.card?.id : envelope.message_id);

/** The most pages read of a list or an inbox, each of PAGE. */
export const MOST_PAGES = 50;
export const PAGE = 200;

/** The answer to a read that the run itself needs. */
export async function read(agent: Agent, tool: string, args: Record<string, unknown>): Promise<Out> {
  const { error, out } = await agent.call(tool, args);
  if (error && out.error === "moved") throw new Stop(MOVED);
  if (error) throw new NotChecked("not_reached", `${tool} of the ${agent.role} was refused: ${out.error}`);
  return out;
}

/** Whether another run than `run` has sent the delivery. The board's own can be about a card of a run that is over. */
export const isOfOther = (run: string, item: Item): boolean => isOwn(item) && item.envelope.sender !== "@board" && !item.envelope.message_id.startsWith(`${run}.`);

export const COMPANY = "another run of this command is using this board. Run one at a time";
export const MOVED = "this board has moved";

/** Stop at mail that is not from this command. */
export function stopAtForeign(agent: Agent, items: Item[]): void {
  const foreign = items.filter((item) => !isOwn(item)).length;
  if (foreign > 0) throw new Stop(`the inbox of the ${agent.role} has mail that is not from this command (${foreign} on one page). Someone else uses this board`);
}

/**
 * Read and acknowledge everything in the agent's inbox. Each page is looked
 * at before its `ack`: mail that is not from this command stays unread, and
 * ends the run. So does mail that another run than `run` has sent, if that is
 * given.
 */
export async function drain(agent: Agent, board: string, run?: string): Promise<Item[]> {
  const all: Item[] = [];
  for (let page = 0; page < MOST_PAGES; page++) {
    const { epoch, items } = (await read(agent, "inbox", { board, limit: PAGE })) as { epoch: string; items: Item[] };
    if (items.length === 0) return all;
    stopAtForeign(agent, items);
    if (run !== undefined && items.some((item) => isOfOther(run, item))) throw new Stop(COMPANY);
    await read(agent, "ack", { board, epoch, through: items.at(-1)!.dseq });
    all.push(...items);
  }
  throw new Stop(`the inbox of the ${agent.role} has no end`);
}

/** Wait for all, and only then throw the first error: no call is left behind. */
export async function together<T>(promises: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(promises);
  const bad = results.find((r) => r.status === "rejected");
  if (bad) throw bad.reason;
  return results.map((r) => (r as PromiseFulfilledResult<T>).value);
}

/** The tools that make an envelope of their arguments. */
export const WRITES = ["claim", "heartbeat", "transition", "link"];

/**
 * The refusals that are up to the host: its limits and its approval gate.
 * They say nothing about the rule that a check asks for.
 */
const HOST = ["rate_limited", "approval_denied", "approval_pending", "home_unreachable"];

/** The most characters of one value in a message. */
const MOST = 100;
const textOf = (value: unknown): string => (value === undefined ? "nothing" : JSON.stringify(value));

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The same value, whatever the order of its members. */
function same(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  try {
    return canonicalize(a as Value) === canonicalize(b as Value);
  } catch {
    // Text that has no canonical bytes is not what anyone sent.
    return false;
  }
}

/** What all checks of a run share. */
export interface Shared {
  agents: Record<Role, Agent>;
  options: RunOptions;
  /** The run ID. */
  run: string;
  net: Net;
  seen: Seen;
  /** A message ID that nobody has used. */
  mid(): string;
  /** Puts `[token]` in place of every token in a text. */
  redact(text: string): string;
}

export class Ctx {
  /** The lead, who gives work out. */
  readonly L: Agent;
  /** The worker. */
  readonly W: Agent;
  /** The reviewer. */
  readonly R: Agent;
  /** The outsider, who has no edge. */
  readonly O: Agent;
  readonly options: RunOptions;
  readonly board: string;
  readonly net: Net;
  /** Every receipt and refusal of the run so far. */
  readonly seen: Seen;
  readonly #shared: Shared;
  /** What each call was, for the message of a failure. */
  readonly #calls = new WeakMap<Call, string>();

  /** `id`: the ID of the check. */
  constructor(
    readonly id: string,
    shared: Shared,
  ) {
    ({ lead: this.L, worker: this.W, reviewer: this.R, outsider: this.O } = shared.agents);
    this.options = shared.options;
    this.board = shared.options.board;
    this.net = shared.net;
    this.seen = shared.seen;
    this.#shared = shared;
  }

  /** The run ID, which every message ID and card ID of the run begins with. */
  get run(): string {
    return this.#shared.run;
  }

  get agents(): Agent[] {
    return [this.L, this.W, this.R, this.O];
  }

  /** A message ID that nobody has used. */
  mid(): string {
    return this.#shared.mid();
  }

  /** The ID of this check's card `name`. */
  card(name: string): string {
    return `${this.#shared.run}.${this.id}.${name}`;
  }

  /** An envelope with a new message ID. */
  envelope(kind: string, to: Agent | string, payload: object = {}, more: Record<string, unknown> = {}): Envelope {
    return { v: 1, board: this.board, message_id: this.mid(), recipient: to instanceof Agent ? to.id : to, kind, payload, ...more };
  }

  /** The envelope that creates this check's card `name`. */
  create(name: string, payload: object = {}): Envelope {
    return this.envelope("card.create", "@board", { title: name, ...payload }, { card: { id: this.card(name) } });
  }

  send(by: Agent, envelope: Envelope, options?: CtxCallOptions): Promise<Call> {
    return this.call(by, "send", { envelope }, options);
  }

  /**
   * Call a tool. The board is filled in, and a new message ID for a tool that
   * writes: give both to send the same call again.
   */
  async call(by: Agent, tool: string, args: Record<string, unknown> = {}, { note, ...options }: CtxCallOptions = {}): Promise<Call> {
    const all = tool === "send" ? args : { board: this.board, ...(WRITES.includes(tool) && { message_id: this.mid() }), ...args };
    const call = await by.call(tool, all, options);
    const { kind, recipient } = (args.envelope ?? {}) as Out;
    const what = kind === undefined ? `${tool} by the ${by.role}` : `${kind} by the ${by.role}${recipient === "@board" ? "" : ` to ${this.#name(recipient)}`}`;
    this.#calls.set(call, note === undefined ? what : `${what} (${note})`);
    return call;
  }

  /** Call a tool with arguments that are JSON text, which goes out as it is (Agent.raw). `note` says what is special about it. */
  async raw(by: Agent, tool: string, text: string, note: string): ReturnType<Agent["raw"]> {
    const answer = await by.raw(tool, text);
    if (answer.call) this.#calls.set(answer.call, `${tool} by the ${by.role} (${note})`);
    return answer;
  }

  #name(id: unknown): string {
    const agent = this.agents.find((a) => a.id === id);
    return agent ? `the ${agent.role}` : String(id);
  }

  /** `wanted`, but `call` is something else. */
  #other(call: Call, wanted: string): Error {
    const { error, out } = call;
    const got = error ? `${out.error} (${out.message})` : typeof out.sig === "string" ? `a receipt with seq ${out.seq}` : "an answer";
    const text = `${this.#calls.get(call) ?? "the call"}: wanted ${wanted}, got ${got}`;
    return error && HOST.includes(out.error) ? new NotChecked("not_reached", text) : new Failed(text);
  }

  /** The answer, which must not be a refusal. */
  ok(call: Call): Out {
    if (call.error) throw this.#other(call, "it to be accepted");
    return call.out;
  }

  /** The refusal, which must have the code and these `details`. */
  refused(call: Call, code: string, details: Record<string, unknown> = {}): Out {
    if (!call.error || call.out.error !== code) throw this.#other(call, code);
    for (const [member, want] of Object.entries(details)) this.equal(call.out.details?.[member], want, `${this.#calls.get(call)}: ${code} with details.${member}`);
    return call.out;
  }

  /** `text` without a token, and with the names of this check's cards in place of their IDs. */
  short(text: string): string {
    return this.#shared.redact(text).replaceAll(this.card(""), "");
  }

  equal(got: unknown, want: unknown, what: string): void {
    if (same(got, want)) return;
    // Before the cut, which could leave a part of a token.
    const texts = [want, got].map((value) => this.short(textOf(value)));
    // Of two objects the first member that differs: cut short, they can look the same.
    if (isObject(got) && isObject(want)) {
      const member = Object.keys({ ...want, ...got }).find((m) => !same(got[m], want[m]));
      if (member !== undefined) this.equal(got[member], want[member], `${what}, member ${member}`);
    }
    // And of two long lists the first entry.
    if (Array.isArray(got) && Array.isArray(want) && texts.some((text) => text.length > MOST)) {
      const at = [...want, undefined].findIndex((entry, i) => !same(got[i], entry));
      this.equal(got[at], want[at], `${what}, entry ${at + 1} (${want.length} wanted, ${got.length} there)`);
    }
    const [wanted, is] = texts.map((text) => (text.length > MOST ? `${text.slice(0, MOST - 3)}...` : text));
    throw new Failed(`${what}: wanted ${wanted}, got ${is}`);
  }

  /** Throw unless `good`. `message` says what the server did. */
  assert(good: boolean, message: string): asserts good {
    if (!good) throw new Failed(message);
  }

  sleep(ms: number): Promise<void> {
    return this.net.sleep(ms);
  }

  /**
   * For a lease of `ms` that a claim or a heartbeat is about to ask for: gives
   * each call back as it is, but throws for a refusal that comes when the
   * lease may have passed. The server can be right then, and only too slow
   * for this check.
   */
  lease(ms: number): (call: Call) => Call {
    const end = performance.now() + ms;
    return (call) => {
      if (call.error && performance.now() >= end) throw new NotChecked("not_reached", `${this.#calls.get(call)}: the answers took too long for a lease of ${ms} ms`);
      return call;
    };
  }

  /** What comes to `agent` and fits `match`: until `count` are there, or for `ms` at most. The rest is mail of this run too (see `drain`), and is acknowledged with it. */
  async arrivals(agent: Agent, count: number, match: (item: Item) => boolean, ms = this.net.limits.arriveMs): Promise<Item[]> {
    const end = performance.now() + ms;
    const found: Item[] = [];
    for (;;) {
      found.push(...(await this.drain(agent)).filter(match));
      if (found.length >= count || performance.now() >= end) return found;
      await this.sleep(100);
    }
  }

  /** Read and acknowledge all that waits for `agent`. Every check begins with four empty inboxes. */
  drain(agent: Agent): Promise<Item[]> {
    return drain(agent, this.board, this.run);
  }

  /**
   * Remember the board as it is, before writes that it must refuse. It
   * empties all four inboxes. `cards`: each card that a refused write names,
   * with the agent who would see a change of it.
   */
  async mark(...cards: [by: Agent, card: string][]): Promise<Mark> {
    await together(this.agents.map((a) => this.drain(a)));
    const shown: Call[] = [];
    for (const [by, card_id] of cards) shown.push(await this.call(by, "get_card", { card_id }));
    return new Mark(this, cards, shown);
  }
}

/** A board as it was, to show that refused writes have left nothing on it. */
class Mark {
  #last: number;

  constructor(
    readonly c: Ctx,
    readonly cards: [by: Agent, card: string][],
    readonly shown: Call[],
  ) {
    this.#last = c.seen.last;
  }

  /**
   * Fails when one of the `refused` writes has left a trace. Each message ID
   * is used again for a good envelope of the same agent. That must commit,
   * with the next `seq`, and nothing else may have come to any inbox. The
   * outsider has no good envelope: the next one of the lead shows its `seq`.
   */
  async nothingStored(refused: { by: Agent; message_id: unknown }[]): Promise<void> {
    const { c } = this;
    const { L, W, R, O } = c;
    const wanted = new Map(c.agents.map((a) => [a, [] as string[]]));
    const commit = async (by: Agent, kind: string, to: Agent, message_id: string) => {
      const receipt = c.ok(await c.send(by, { ...c.envelope(kind, to), message_id }, { note: "after refused writes" }));
      if (receipt.seq !== this.#last + 1) {
        throw new Failed(`seq went from ${this.#last} to ${receipt.seq} for one write: the server stored a write it did not return, or someone else is writing to this board`);
      }
      this.#last = receipt.seq;
      wanted.get(to)!.push(`${by.id} ${message_id}`);
    };
    const used = new Map(refused.map(({ by, message_id }) => [`${by.id} ${message_id}`, { by, message_id: String(message_id) }]));
    if (refused.some(({ by }) => by === O)) await commit(L, "message", W, c.mid());
    for (const { by, message_id } of used.values()) {
      if (by === L) await commit(L, "message", W, message_id);
      if (by === W) await commit(W, "message", L, message_id);
      // The reviewer may send no message.
      if (by === R) await commit(R, "assign", W, message_id);
    }
    const inboxes = await together(c.agents.map((a) => c.drain(a)));
    for (const [i, agent] of c.agents.entries()) {
      c.equal(inboxes[i]!.map(({ envelope }) => `${envelope.sender} ${envelope.message_id}`), wanted.get(agent), `the inbox of the ${agent.role} after refused writes`);
    }
    // Of a refusal only the code: its message is free text.
    const shape = ({ error, out }: Call) => (error ? out.error : out);
    for (const [i, [by, card_id]] of this.cards.entries()) {
      c.equal(shape(await c.call(by, "get_card", { card_id })), shape(this.shown[i]!), `card ${card_id} after refused writes`);
    }
  }
}
