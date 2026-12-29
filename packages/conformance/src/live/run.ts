// The live run: look at the board, make sure that it is for testing, run the
// checks one after another, tidy up, and report. Nothing here throws: what
// went wrong is in the report.

import { Agent, type Call, HttpRefusal, HttpTrouble, type Role, Seen, TERMINAL } from "./agent";
import { otherUrlOf } from "./args";
import { verifySegment } from "./chain";
import { COMPANY, Ctx, drain, isOfOther, isOwn, isOwnId, type Item, MOST_PAGES, MOVED, PAGE, PREFIX, read, type Shared, stopAtForeign, together } from "./context";
import { CHECKS, type CheckId, GAPS, ITEMS, RECEIPTS, SECONDS } from "./items";
import { Net, type NetLimits } from "./net";
import { Failed, messageOf, NotApplicable, NotChecked, Stop } from "./outcome";
import { cleaner, makeReport, type Part, type Report } from "./report";
import { redactor, type Tokens } from "./secrets";
import { edgeDiff } from "./setup";

export type { Report } from "./report";

export interface RunOptions {
  /** The MCP endpoint. */
  url: URL;
  /** The board to write to. It must be made for this. */
  board: string;
  /** Its key_id. */
  key: string;
  /** The home locator that its ticket names. */
  home?: string;
  tokens: Tokens;
  /** A second board on the server, for the restricted token. */
  otherBoard?: string;
  homeUrl: URL;
  /** The wake stream, without the agent ID. */
  wakeUrl?: URL;
  /** Run although `whoami` does not list the expected edges. */
  policyIsSet?: boolean;
  /** Only these checks. The rest is reported as not reached. */
  only?: readonly CheckId[];
  /** Ends the run. It still tidies up and reports. */
  signal?: AbortSignal;
  /** Gets warnings and progress, a line at a time. */
  say?(line: string): void;
  /** For tests. */
  limits?: Partial<NetLimits>;
}

const ROLES: readonly Role[] = ["lead", "worker", "reviewer", "outsider"];
/** The most rows of a wrong policy that are printed. */
const LINES = 50;
/** How long the ends of the four sessions may take together. A server need not answer them. */
const CLOSE_MS = 3_000;
/** How long the run watches a board that another run may be using. */
const WATCH_MS = 2_000;
/** The items whose checks look at all that the run has seen, so they come last. */
const LAST = [24, 14];

/**
 * The end of the ID of a run's first card. It is `rejected` on a board that
 * was found good, and only then. Its message ID is the same, so a later run
 * can ask for its receipt when the first one broke off.
 */
const MARKER = "0.marker";

/** Ten random characters. A message ID is used up for good, so each run needs its own. */
function randomName(): string {
  const letters = "abcdefghijklmnopqrstuvwxyz234567";
  return [...crypto.getRandomValues(new Uint8Array(10))].map((b) => letters[b % 32]).join("");
}

/** The cards that `list_cards` shows to `agent` after `after`, all pages. */
async function* cards(agent: Agent, board: string, args: Record<string, unknown>): AsyncGenerator<{ id: string; state: string; generation: number; holder?: string }> {
  let after = args.after;
  for (let page = 0; page < MOST_PAGES; page++) {
    const { cards, next } = await read(agent, "list_cards", { board, limit: PAGE, ...args, ...(after !== undefined && { after }) });
    yield* cards;
    if (next === undefined) return;
    after = next;
  }
  throw new Stop(`the ${agent.role} can see more than ${MOST_PAGES * PAGE} cards. Use a new board`);
}

class Run {
  readonly id = `${PREFIX}${randomName()}`;
  readonly net: Net;
  readonly seen = new Seen();
  readonly agents: Record<Role, Agent>;
  readonly shared: Shared;
  /** The results so far. */
  readonly parts = new Map<string, Part>();
  /** Whether the board is for testing: the first card of some run was its first receipt. */
  #good = false;
  /** The cards of other runs that the guard has seen. */
  readonly #others = new Set<string>();
  /** Whether a failed check has waited for another run to show itself. */
  #watched = false;
  #messages = 0;

  constructor(readonly o: RunOptions) {
    const urls = [o.url, o.homeUrl, ...(o.wakeUrl ? [o.wakeUrl] : []), ...(o.otherBoard === undefined ? [] : [otherUrlOf(o.url, o.board, o.otherBoard)])];
    this.net = new Net(new Set(urls.map((url) => url.origin)), o.limits);
    const agent = (role: Role) => new Agent(role, this.net, o.url, o.tokens[role as "lead"], this.seen);
    this.agents = { lead: agent("lead"), worker: agent("worker"), reviewer: agent("reviewer"), outsider: agent("outsider") };
    this.shared = { agents: this.agents, options: o, run: this.id, net: this.net, seen: this.seen, mid: () => `${this.id}.m${++this.#messages}`, redact: redactor(o.tokens) };
  }

  get all(): Agent[] {
    return ROLES.map((role) => this.agents[role]);
  }

  /** Begin four sessions, and ask who each token is. Returns the answers of `whoami`. */
  async connect() {
    const answers = [];
    for (const agent of this.all) {
      try {
        await agent.connect();
        const { error, out } = await agent.call("whoami", { board: this.o.board });
        if (!error) {
          answers.push(out as { agent: string; board: string; inbox: { cursor: number }; edges: { action: string; resource: string }[]; complete: boolean });
          continue;
        }
        if (out.error === "moved") throw new Stop(MOVED);
        throw new Stop(`whoami of the ${agent.role} was refused: ${out.error}. Is --test-board a board of this server, and are the tokens good on it?`);
      } catch (e) {
        if (!(e instanceof HttpRefusal || e instanceof HttpTrouble)) throw e;
        if (e.status === 401) throw new Stop(`the token of the ${agent.role} was refused (HTTP 401)`);
        if (e.status === 409) throw new Stop("this board has moved (HTTP 409)");
        throw new Stop(`the ${agent.role} cannot connect: ${e.message}`);
      }
    }
    return answers;
  }

  /** Stop unless the board is the one that was named, has the policy of the test, and shows no use but by this command. It writes nothing new. */
  async guard(): Promise<void> {
    const { board, policyIsSet } = this.o;
    const answers = await this.connect();
    for (const [i, agent] of this.all.entries()) {
      if (answers[i]!.board !== board) throw new Stop("the server gives another board than --test-board");
      agent.id = answers[i]!.agent;
      agent.start = answers[i]!.inbox.cursor;
    }
    if (new Set(this.all.map((a) => a.id)).size < ROLES.length) throw new Stop("the four tokens must be for four different agents");

    const ids = { lead: this.agents.lead.id, worker: this.agents.worker.id, reviewer: this.agents.reviewer.id };
    const lines = this.all.flatMap((agent, i) => {
      const { missing, extra } = edgeDiff(ids, agent.id, answers[i]!);
      const line = (word: string) => (e: { action: string; resource: string }) => `${word}: ${agent.id} ${e.action} ${e.resource}`;
      return [...missing.map(line("missing")), ...extra.map(line("extra"))];
    });
    if (lines.length > LINES) lines.splice(LINES, Infinity, `and ${lines.length - LINES} more`);
    if (lines.length > 0 && !policyIsSet) throw new Stop("whoami does not list the edges that the test board needs (see README.md). If the policy is right all the same, give --policy-is-set", lines);

    let foreign = 0;
    let isBusy = false;
    const known = new Set<string>();
    const markers = new Set<string>();
    for (const agent of this.all) {
      const { items } = (await read(agent, "inbox", { board, limit: PAGE })) as { items: Item[] };
      foreign += items.filter((item) => !isOwn(item)).length;
      isBusy ||= items.length > 0;
      for await (const { id, state } of cards(agent, board, {})) {
        if (!isOwnId(id)) known.add(id);
        else {
          this.#others.add(id);
          isBusy ||= !TERMINAL.includes(state);
          if (id.endsWith(`.${MARKER}`)) state === "rejected" ? (this.#good = true) : markers.add(id);
        }
      }
    }
    foreign += known.size;
    // What they are is nobody's business here.
    if (foreign > 0) throw new Stop(`this board has ${foreign} messages or cards that are not from this command, so it is not a test board`);
    // A run that broke off could not say that the board was good. The same call gives the receipt that it got.
    for (const id of this.#good ? [] : markers) {
      const { error, out } = await this.#first(id);
      if (!error && out.seq === 1) this.#good = true;
    }
    if (!this.#good && answers.some((a) => a.inbox.cursor > 0)) throw new Stop("these agents have read mail on this board, and not in an earlier run, so it is not a test board");
    // What is open or unread is left from a run that broke off, or of one that goes on now.
    if (!isBusy) return;
    await this.net.sleep(WATCH_MS);
    if (await this.#hasNewCards()) throw new Stop(COMPANY);
  }

  /** Create the first card of a run, or ask once more what came of it. */
  #first(id: string): Promise<Call> {
    const envelope = { v: 1, board: this.o.board, message_id: id, recipient: "@board", kind: "card.create", card: { id }, payload: { title: "Conformance run" } };
    return this.agents.lead.call("send", { envelope });
  }

  /** Whether another run has made a card since the guard looked. */
  async #hasNewCards(): Promise<boolean> {
    for await (const { id } of cards(this.agents.lead, this.o.board, {})) if (isOwnId(id) && !id.startsWith(`${this.id}.`) && !this.#others.has(id)) return true;
    return false;
  }

  /** Whether the board has moved since the run began. A home that has moved it need refuse only writes, so it asks for one that commits on no board. */
  async #hasMoved(): Promise<boolean> {
    const args = { board: this.o.board, message_id: this.shared.mid(), card_id: `${this.id}.0.none`, generation: 1, to: "canceled" };
    return this.agents.lead.call("transition", args).then(
      ({ error, out }) => error && out.error === "moved",
      (e) => e instanceof HttpTrouble && e.status === 409,
    );
  }

  /** Stop when another run has made a card since the guard looked, or when it or someone else has sent a message that is not read yet. */
  async #stopAtCompany(): Promise<void> {
    for (const agent of this.all) {
      const { items } = (await read(agent, "inbox", { board: this.o.board, limit: PAGE })) as { items: Item[] };
      stopAtForeign(agent, items);
      if (items.some((item) => isOfOther(this.id, item))) throw new Stop(COMPANY);
    }
    if (await this.#hasNewCards()) throw new Stop(COMPANY);
  }

  /** Why a check may have failed though the server is good. */
  async #disturbed(): Promise<Stop | undefined> {
    try {
      if (await this.#hasMoved()) return new Stop(MOVED);
      await this.#stopAtCompany();
      // A run that has gone on since before this one shows itself with its next card.
      if (this.#watched || this.#others.size === 0) return undefined;
      this.#watched = true;
      await this.net.sleep(WATCH_MS);
      await this.#stopAtCompany();
    } catch (e) {
      if (e instanceof Stop) return e;
    }
    return undefined;
  }

  /** Cancel the open cards whose ID begins with `prefix`, or only those `of` a set. Returns how many stay open. */
  async cancel(prefix: string, of?: ReadonlySet<string>): Promise<number> {
    const { board } = this.o;
    let left = 0;
    // The outsider too: a server that is wrong may have let it make one.
    for (const agent of this.all) {
      for await (const card of cards(agent, board, { role: "owner", after: prefix })) {
        if (!card.id.startsWith(prefix)) break;
        if (isOwnId(card.id) && (of?.has(card.id) ?? true) && !TERMINAL.includes(card.state) && !(await this.#cancelOne(agent, card))) left++;
      }
    }
    return left;
  }

  /** End one card. Its lease can pass between the reading and the write, so there is a second try. */
  async #cancelOne(agent: Agent, { id, generation, holder }: { id: string; generation: number; holder?: string }): Promise<boolean> {
    const to = this.#good && id === `${this.id}.${MARKER}` ? "rejected" : "canceled";
    const { board } = this.o;
    for (let again = false; ; again = true) {
      // Its own holder has to name the lease too.
      const lease_epoch = holder === agent.id ? (await read(agent, "get_card", { board, card_id: id })).lease_epoch : undefined;
      const { error, out } = await agent.call("transition", { board, message_id: this.shared.mid(), card_id: id, generation, to, ...(lease_epoch !== undefined && { lease_epoch }) });
      // A cascade was faster.
      if (!error || (out.error === "illegal_transition" && TERMINAL.includes(out.details?.from))) return true;
      if (again || out.error !== "stale_generation" || typeof out.details?.current !== "number") return false;
      generation = out.details.current;
      holder = undefined;
    }
  }

  /**
   * The first write: one card, over again at once. On a board with other
   * receipts, or with another key, it is the last write too, but for the cards
   * that an earlier run left open. How it ends tells a later run whether the
   * board was good: a board that was refused once is refused again.
   */
  async marker(): Promise<void> {
    const id = `${this.id}.${MARKER}`;
    const { error, out } = await this.#first(id);
    if (error) throw new Stop(`the first card was refused: ${out.error}`);
    this.seen.began = out.seq;
    if (out.seq === 1) this.#good = true;
    // Every other run can now see that this one is here, and only then may it touch what could be theirs.
    if (await this.#hasNewCards()) throw new Stop(COMPANY);
    await this.#cancelOne(this.agents.lead, { id, generation: 1 });
    await this.cancel(PREFIX, this.#others);
    if (!this.#good) throw new Stop("this board has other receipts, so it is not a test board");
    if (out.key !== this.o.key) throw new Stop("the key of the board is another one than --key or --ticket gives");
    for (const agent of this.all) await drain(agent, this.o.board);
  }

  async checks(): Promise<void> {
    const { only, say } = this.o;
    const order = (Object.keys(CHECKS) as CheckId[]).map((id) => ({ id, def: CHECKS[id] }));
    const rank = (item: number) => LAST.indexOf(item);
    order.sort((a, b) => rank(a.def.item) - rank(b.def.item) || a.def.item - b.def.item);
    let item = 0;
    for (const { id, def } of order) {
      if (only && !only.includes(id)) continue;
      if (def.item !== item) say?.(`Item ${(item = def.item)}: ${ITEMS[item]}`);
      await this.#check(id);
      this.net.signal.throwIfAborted();
    }
  }

  /** Run one check, and cancel the cards it leaves open: a lease that passed later would write a receipt into another check. */
  async #check(id: CheckId): Promise<void> {
    const { item, title, spec, run } = CHECKS[id];
    const pace = { left: this.net.limits.limitMs };
    for (const agent of this.all) agent.pace = pace;
    const c = new Ctx(id, this.shared);
    const start = performance.now();
    let stop: Stop | undefined;
    const part = await (async (): Promise<Omit<Part, "id" | "item" | "title">> => {
      try {
        await together(this.all.map((agent) => c.drain(agent)));
        await run(c);
        return { status: "passed" };
      } catch (e) {
        if (e instanceof Stop) stop = e;
        else if (e instanceof Failed || (e instanceof HttpTrouble && e.status === 409)) stop = await this.#disturbed();
        // Unless the run has moved the board itself, which the server must not let it do.
        if (stop && !this.seen.moved) e = stop;
        if (e instanceof Failed) return { status: "failed", reason: c.short(e.message), spec };
        if (e instanceof NotApplicable) return { status: "not_applicable", reason: e.message };
        if (e instanceof NotChecked) return { status: "not_checked", kind: e.kind, reason: c.short(e.message) };
        return { status: "not_checked", kind: "runner_error", reason: messageOf(e) };
      }
    })();
    this.parts.set(id, { id, item, title, ms: Math.round(performance.now() - start), ...part });
    if (stop) throw stop;
    const own = c.card("");
    if (![...this.seen.open].some((card) => card.startsWith(own))) return;
    // Those it cannot cancel are tried again at the end, and counted then.
    await this.cancel(own).catch(() => {});
  }

  /** Leave no open card and no mail. Returns how many cards are still open, or null when it could not tell. */
  async cleanUp(): Promise<number | null> {
    this.net.restart();
    const pace = { left: this.net.limits.cleanupMs };
    for (const agent of this.all) agent.pace = pace;
    const timer = setTimeout(() => this.net.stop("the cleanup took too long"), this.net.limits.cleanupMs);
    let left: number | null = null;
    try {
      left = await this.cancel(`${this.id}.`);
      for (const agent of this.all) await drain(agent, this.o.board, this.id);
    } catch {
      // What it has not done is in the report, and the run has said why it ended.
    } finally {
      clearTimeout(timer);
    }
    return left;
  }

  /** What the receipts of the run amount to. */
  async chain(): Promise<Report["chain"]> {
    const segment = await verifySegment(this.seen.rows, this.o.key, this.o.board, AbortSignal.timeout(this.net.limits.cleanupMs)).catch(() => undefined);
    if (!segment?.ok || segment.receipts === 0) return null;
    const { receipts, links, unseen, first } = segment;
    return { receipts, links, unseen, from_start: first === 1 };
  }

  /** What the run has written, as far as it was told. */
  written(cards_left_open: number | null): Report["written"] {
    const receipts = new Set<unknown>();
    const cards = new Set<unknown>();
    for (const { receipt } of this.seen.rows) {
      const { seq, message_id, card } = receipt as { seq: number; message_id: string; card?: { id: string } };
      const own = card?.id.startsWith(`${this.id}.`) === true;
      if (own) cards.add(card!.id);
      if (own || message_id.startsWith(`${this.id}.`)) receipts.add(seq);
    }
    return { receipts: receipts.size, cards: cards.size, cards_left_open };
  }
}

/** Test the server at `o.url` and report. It writes to the board for good. */
export async function runLive(o: RunOptions): Promise<Report> {
  const started_at = Date.now();
  const start = performance.now();
  const tidy = cleaner(o.tokens);
  const say = o.say && ((line: string) => o.say!(tidy(line)));
  const run = new Run({ ...o, say });
  const { net } = run;

  let cleaning = false;
  // The cleanup has a limit of its own.
  const interrupt = () => {
    if (!cleaning) net.stop("the run was interrupted");
  };
  if (o.signal?.aborted) interrupt();
  o.signal?.addEventListener("abort", interrupt);
  const timer = setTimeout(() => net.stop(`the run took longer than ${net.limits.runMs / 60_000} minutes`), net.limits.runMs);

  say?.(`This writes about ${RECEIPTS} receipts to board ${o.board} at ${o.url.host}, for good: message IDs, cards and receipts cannot be deleted. It takes about ${SECONDS} seconds, and longer over a slow network.`);
  let ended: string | null = null;
  let wrote = false;
  let left: number | null = 0;
  try {
    await run.guard();
    wrote = true;
    await run.marker();
    await run.checks();
  } catch (e) {
    ended = net.stopped ?? messageOf(e);
    if (e instanceof Stop) for (const line of e.lines) say?.(line);
  }
  clearTimeout(timer);
  cleaning = true;
  if (wrote) left = await run.cleanUp();
  cleaning = false;

  for (const [id, { item, title }] of Object.entries(CHECKS)) {
    if (!run.parts.has(id)) run.parts.set(id, { id, item, title, status: "not_checked", kind: "not_reached", reason: o.only && !o.only.includes(id as CheckId) ? "not selected" : (ended ?? "the run did not come to it") });
  }
  const gaps = GAPS.map(({ id, item, title, kind, reason }): Part => ({ id, item, title, status: "not_checked", kind, reason: typeof reason === "string" ? reason : reason(run.seen) }));
  const chain = await run.chain();
  const closing = setTimeout(() => net.close(), CLOSE_MS);
  await Promise.all(run.all.map((agent) => agent.close()));
  clearTimeout(closing);
  o.signal?.removeEventListener("abort", interrupt);
  net.close();
  return makeReport(
    {
      url: o.url,
      board: o.board,
      run: { id: wrote ? run.id : null, started_at, ms: Math.round(performance.now() - start), complete: ended === null, ended },
      parts: [...Object.keys(CHECKS).map((id) => run.parts.get(id)!), ...gaps],
      chain,
      written: run.written(left),
    },
    tidy,
  );
}
