// Prometheus metrics for the hosts (THE-1935), after Reliquary-TC's
// observability strip (packages/server/src/metrics/registry.ts there):
//
// - Each recorder has its own private registry, never a global one, so two
//   hosts in one process (or in tests) never share series.
// - The recorder is always live. Counting is an in-memory add; it backs the
//   optional /metrics scrape endpoint (metrics-endpoint.ts), which is off
//   unless the operator starts it.
// - Labels are closed sets declared with each family. A value outside the
//   set is counted as "other", so no label can carry a card id, message id,
//   agent id, token or any other caller-chosen text, and cardinality is
//   fixed by construction.
// - Counting is observation: a recorder that throws must never change or
//   fail the call it reports. Callers go through `observe` below.
//
// Workers-safe: no Bun or Node imports. The scrape endpoint is Bun only.

import error from "../../../spec/schemas/error.schema.json";

type LabelSet<L extends string> = { readonly [K in L]: readonly string[] };
type Values<L extends string> = { readonly [K in L]: string };

/** The value any label takes when the observed value is not in its set. */
export const OTHER = "other";

/** Prometheus client library default buckets, in seconds (Reliquary's tool duration uses them too). */
export const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

/** The text exposition format this registry writes. */
export const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function escapeLabel(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function escapeHelp(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function number(n: number): string {
  if (n === Number.POSITIVE_INFINITY) return "+Inf";
  if (n === Number.NEGATIVE_INFINITY) return "-Inf";
  if (Number.isNaN(n)) return "NaN";
  return String(n);
}

function labelText(names: readonly string[], values: readonly string[], extra?: [string, string]): string {
  const parts = names.map((n, i) => `${n}="${escapeLabel(values[i]!)}"`);
  if (extra) parts.push(`${extra[0]}="${escapeLabel(extra[1])}"`);
  return parts.length === 0 ? "" : `{${parts.join(",")}}`;
}

abstract class Family<L extends string> {
  readonly names: readonly L[];
  protected readonly allowed: LabelSet<L>;

  constructor(
    readonly name: string,
    readonly help: string,
    labels: LabelSet<L>,
  ) {
    if (!NAME.test(name)) throw new Error(`metric name ${name} is not valid`);
    this.names = Object.keys(labels) as L[];
    for (const n of this.names) {
      if (!LABEL.test(n) || n === "le") throw new Error(`label name ${n} is not valid`);
    }
    this.allowed = labels;
  }

  /** The label values in declared order, each mapped into its closed set. */
  protected key(values: Values<L>): string[] {
    return this.names.map((n) => {
      const v = values[n];
      return this.allowed[n].includes(v) ? v : OTHER;
    });
  }

  abstract readonly type: "counter" | "gauge" | "histogram";
  abstract samples(): string[];

  render(): string {
    return [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} ${this.type}`, ...this.samples()].join("\n");
  }
}

export class Counter<L extends string = never> extends Family<L> {
  readonly type = "counter";
  readonly #values = new Map<string, { labels: string[]; value: number }>();

  /** Add `n` (default 1). A negative or non-finite `n` is ignored: counters only go up. */
  inc(labels: Values<L>, n = 1): void {
    if (!(n >= 0) || !Number.isFinite(n)) return;
    const labelValues = this.key(labels);
    const k = JSON.stringify(labelValues);
    const entry = this.#values.get(k);
    if (entry) entry.value += n;
    else this.#values.set(k, { labels: labelValues, value: n });
  }

  /** The current value for these labels (0 if never counted). */
  get(labels: Values<L>): number {
    return this.#values.get(JSON.stringify(this.key(labels)))?.value ?? 0;
  }

  samples(): string[] {
    // An unlabelled counter is shown at zero before its first count.
    if (this.names.length === 0 && this.#values.size === 0) return [`${this.name} 0`];
    return [...this.#values.values()].map((e) => `${this.name}${labelText(this.names, e.labels)} ${number(e.value)}`);
  }
}

/** A gauge read when scraped, from every source registered on it, summed. */
export class Gauge extends Family<never> {
  readonly type = "gauge";
  // Keyed per registration, so the same reader added twice counts twice
  // and each remover takes away only its own registration.
  readonly #sources = new Map<symbol, () => number>();

  constructor(name: string, help: string) {
    super(name, help, {});
  }

  /** Add a source; returns a function that removes it. */
  source(read: () => number): () => void {
    const id = Symbol();
    this.#sources.set(id, read);
    return () => void this.#sources.delete(id);
  }

  get(): number {
    let total = 0;
    for (const read of this.#sources.values()) {
      try {
        const v = read();
        if (Number.isFinite(v)) total += v;
      } catch {
        // A broken source reads as nothing; it must not fail the scrape.
      }
    }
    return total;
  }

  samples(): string[] {
    return [`${this.name} ${number(this.get())}`];
  }
}

export class Histogram<L extends string = never> extends Family<L> {
  readonly type = "histogram";
  readonly #buckets: readonly number[];
  readonly #values = new Map<string, { labels: string[]; counts: number[]; sum: number; count: number }>();

  constructor(name: string, help: string, labels: LabelSet<L>, buckets: readonly number[] = DEFAULT_BUCKETS) {
    super(name, help, labels);
    if (buckets.some((b, i) => !Number.isFinite(b) || (i > 0 && b <= buckets[i - 1]!))) {
      throw new Error(`buckets of ${name} must be finite and increasing`);
    }
    this.#buckets = buckets;
  }

  observe(labels: Values<L>, value: number): void {
    if (!Number.isFinite(value)) return;
    const labelValues = this.key(labels);
    const k = JSON.stringify(labelValues);
    let entry = this.#values.get(k);
    if (!entry) {
      entry = { labels: labelValues, counts: this.#buckets.map(() => 0), sum: 0, count: 0 };
      this.#values.set(k, entry);
    }
    for (let i = 0; i < this.#buckets.length; i++) if (value <= this.#buckets[i]!) entry.counts[i]!++;
    entry.sum += value;
    entry.count++;
  }

  /** How many observations these labels have. */
  count(labels: Values<L>): number {
    return this.#values.get(JSON.stringify(this.key(labels)))?.count ?? 0;
  }

  samples(): string[] {
    const out: string[] = [];
    for (const e of this.#values.values()) {
      // Buckets are cumulative: each count already includes every smaller bucket.
      this.#buckets.forEach((b, i) => {
        out.push(`${this.name}_bucket${labelText(this.names, e.labels, ["le", number(b)])} ${e.counts[i]}`);
      });
      out.push(`${this.name}_bucket${labelText(this.names, e.labels, ["le", "+Inf"])} ${e.count}`);
      out.push(`${this.name}_sum${labelText(this.names, e.labels)} ${number(e.sum)}`);
      out.push(`${this.name}_count${labelText(this.names, e.labels)} ${e.count}`);
    }
    return out;
  }
}

/** A private set of metric families and their text exposition. */
export class Registry {
  readonly #families: Family<string>[] = [];
  readonly contentType = CONTENT_TYPE;

  counter<L extends string = never>(name: string, help: string, labels: LabelSet<L> = {} as LabelSet<L>): Counter<L> {
    return this.#add(new Counter<L>(name, help, labels));
  }

  gauge(name: string, help: string): Gauge {
    return this.#add(new Gauge(name, help));
  }

  histogram<L extends string = never>(
    name: string,
    help: string,
    labels: LabelSet<L> = {} as LabelSet<L>,
    buckets: readonly number[] = DEFAULT_BUCKETS,
  ): Histogram<L> {
    return this.#add(new Histogram<L>(name, help, labels, buckets));
  }

  #add<F extends Family<string>>(family: F): F {
    if (this.#families.some((f) => f.name === family.name)) throw new Error(`metric ${family.name} is registered twice`);
    this.#families.push(family as unknown as Family<string>);
    return family;
  }

  /** Every family in the Prometheus text format, version 0.0.4. */
  metrics(): string {
    return `${this.#families.map((f) => f.render()).join("\n")}\n`;
  }
}

/** Board calls that write, as the shell names them (`op` of the core's JSON ABI). */
export const WRITE_OPS = ["init", "send", "forward", "expire", "cascade_next", "ack", "move", "import"] as const;
export type WriteOp = (typeof WRITE_OPS)[number];

/**
 * How a write ended: `committed` signed a receipt, `duplicate` returned a
 * stored one, `applied` changed the store without a receipt (an ack, an
 * init, an import), `refused` is a section 10 refusal, and `failed` a host
 * failure (rolled back).
 */
export const WRITE_OUTCOMES = ["committed", "duplicate", "applied", "refused", "failed"] as const;
export type WriteOutcome = (typeof WRITE_OUTCOMES)[number];

/** The section 10 error codes: the closed set of refusal codes. */
export const ERROR_CODES: readonly string[] = error.properties.error.enum;

/**
 * The eleven tool names of spec section 11, the `tool` label's set. The same
 * list as TOOL_NAMES in tools.ts (a test holds them equal); kept here so
 * this module imports nothing of the host's.
 */
export const TOOL_LABELS = ["send", "inbox", "ack", "ready", "get_card", "list_cards", "claim", "heartbeat", "transition", "link", "whoami"] as const;

/** An MCP tool call's terminal status, as Reliquary-TC labels it: `ok`, `denied` or `error`. */
export const TOOL_STATUSES = ["ok", "denied", "error"] as const;
export type ToolStatus = (typeof TOOL_STATUSES)[number];

/** How a lease or cascade step ended. */
export const STEP_OUTCOMES = ["committed", "failed"] as const;

/**
 * The host metrics catalog. Every family is process-wide: there is no board
 * label, since boards are created at run time and a label per board would
 * grow without bound. Per-board detail belongs in spans (see telemetry.ts).
 */
export class Metrics {
  readonly registry = new Registry();
  readonly writes = this.registry.counter(
    "caravanserai_writes_total",
    "Board writes by operation and outcome: committed (signed a receipt), duplicate (returned a stored receipt), applied (changed the store without a receipt), refused (a section 10 refusal) or failed (a host failure, rolled back).",
    { op: WRITE_OPS, outcome: WRITE_OUTCOMES },
  );
  readonly refusals = this.registry.counter(
    "caravanserai_write_refusals_total",
    "Refused board writes by operation and section 10 error code.",
    { op: WRITE_OPS, code: ERROR_CODES },
  );
  readonly receipts = this.registry.counter(
    "caravanserai_receipts_total",
    "Receipts signed and committed, one per new seq on any board (sends, expiries, cascades and moves).",
  );
  readonly leaseExpiries = this.registry.counter(
    "caravanserai_lease_expiries_total",
    "Lease expiries by outcome: committed (card.expire written) or failed (refused or rolled back; retried by the next settle pass).",
    { outcome: STEP_OUTCOMES },
  );
  readonly cascades = this.registry.counter(
    "caravanserai_cascades_total",
    "Queued cascade steps run, by outcome: committed (card.cascade written) or failed (left queued for the next drain).",
    { outcome: STEP_OUTCOMES },
  );
  readonly wakePublished = this.registry.counter(
    "caravanserai_wake_events_published_total",
    "Wake events stored in a recipient's channel.",
  );
  readonly wakeDelivered = this.registry.counter(
    "caravanserai_wake_events_delivered_total",
    "Wake event frames sent to an open socket, live or replayed on connect.",
  );
  readonly wakeSockets = this.registry.gauge("caravanserai_wake_sockets", "Open wake stream sockets.");
  readonly toolCalls = this.registry.counter(
    "caravanserai_mcp_requests_total",
    "MCP tool calls by tool and terminal status: ok, denied (a 401, 403 or 429 class refusal) or error (any other refusal or a host failure).",
    { tool: TOOL_LABELS, status: TOOL_STATUSES },
  );
  readonly toolDuration = this.registry.histogram(
    "caravanserai_mcp_request_duration_seconds",
    "MCP tool call wall time in seconds, by tool, without the time an inbox call was held for a delivery.",
    { tool: TOOL_LABELS },
  );

  /** The text exposition, for a scrape. */
  metrics(): string {
    return this.registry.metrics();
  }

  get contentType(): string {
    return CONTENT_TYPE;
  }

  /**
   * Record the end of one board write from the core's response; undefined
   * when the call threw (a host failure).
   */
  write(op: string, response: Record<string, unknown> | undefined): void {
    if (!isWriteOp(op)) return;
    const end = writeOutcome(response);
    if (!end) return;
    this.writes.inc({ op, outcome: end.outcome });
    if (end.code !== undefined) this.refusals.inc({ op, code: end.code });
    if (end.outcome === "committed") this.receipts.inc({});
    const step = end.outcome === "committed" ? "committed" : end.outcome === "refused" || end.outcome === "failed" ? "failed" : undefined;
    if (step && op === "expire") this.leaseExpiries.inc({ outcome: step });
    if (step && op === "cascade_next") this.cascades.inc({ outcome: step });
  }

  /** Record one finished MCP tool call. */
  toolCall(tool: string, status: ToolStatus, seconds: number): void {
    this.toolCalls.inc({ tool, status });
    this.toolDuration.observe({ tool }, seconds);
  }
}

export function isWriteOp(op: string): op is WriteOp {
  return (WRITE_OPS as readonly string[]).includes(op);
}

/**
 * How a write ended, from the core's response (undefined: the call threw).
 * Undefined when nothing was written: `expire_first` (the retry is the
 * write), an expiry that found no passed lease, or an empty cascade queue.
 */
export function writeOutcome(
  response: Record<string, unknown> | undefined,
): { outcome: WriteOutcome; code?: string; seq?: number } | undefined {
  if (response === undefined || typeof response.host_error === "string") return { outcome: "failed" };
  if (typeof response.error === "string") return { outcome: "refused", code: response.error };
  if (typeof response.duplicate === "string") return { outcome: "duplicate" };
  if (!("ok" in response) || response.ok === null) return undefined;
  const ok = response.ok as { receipt?: unknown; seq?: unknown };
  if (typeof ok === "object" && typeof ok.receipt === "string") {
    return typeof ok.seq === "number" ? { outcome: "committed", seq: ok.seq } : { outcome: "committed" };
  }
  return { outcome: "applied" };
}

/**
 * Run `fn` against the recorder, if there is one, and swallow anything it
 * throws: metrics are observation and must never fail the call they report.
 */
export function observe(metrics: Metrics | undefined, fn: (m: Metrics) => void): void {
  if (!metrics) return;
  try {
    fn(metrics);
  } catch {
    // Observation only.
  }
}
