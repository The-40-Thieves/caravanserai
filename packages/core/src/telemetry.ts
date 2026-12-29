// OpenTelemetry spans for the hosts (THE-1935), after Reliquary-TC's strip
// (packages/server/src/otel there): one SERVER span per MCP tool call, named
// for the tool, and one INTERNAL span per board write, with attributes under
// a `caravanserai.*` namespace.
//
// Only @opentelemetry/api is used. No SDK, exporter or provider is bundled:
// the deployment registers a tracer provider (or passes a tracer in), and
// until it does every span is the API's no-op span.
//
// Attributes carry no secrets and no caller-chosen text: the board id (only
// when it is a well-formed ULID), the tool or operation name, the outcome,
// the section 10 error code and the committed seq. Never a token, an agent
// id, a message id, a card id, a payload or an error message. A failure is
// recorded as its code only: no exception event, no message, no stack.
//
// Tracing is observation: a tracer that throws never changes or fails the
// call it wraps. Workers-safe: no Bun or Node imports.

import { context, type Span, SpanKind, SpanStatusCode, type Tracer, trace } from "@opentelemetry/api";
import { ERROR_CODES, isWriteOp, type Metrics, observe, TOOL_LABELS, writeOutcome } from "./metrics";
import { ULID } from "./ulid";

/** The instrumentation scope name, for `trace.getTracer`. */
export const TRACER_NAME = "caravanserai";

/** Span attribute keys. */
export const SPAN_ATTR = {
  board: "caravanserai.board",
  tool: "caravanserai.tool",
  op: "caravanserai.op",
  status: "caravanserai.status",
  errorCode: "caravanserai.error_code",
  seq: "caravanserai.seq",
  durationMs: "caravanserai.duration_ms",
  heldMs: "caravanserai.held_ms",
} as const;

/** What a host records to. Both members are optional. */
export interface Telemetry {
  /** The metrics recorder. Absent: nothing is counted. */
  metrics?: Metrics;
  /** The tracer. Absent: the global one, `trace.getTracer("caravanserai")`. */
  tracer?: Tracer;
}

type Json = Record<string, unknown>;

/** The board id, if it is one: anything else stays out of the span. */
export function boardAttr(board: unknown): string | undefined {
  return typeof board === "string" && ULID.test(board) ? board : undefined;
}

function tracerOf(t: Telemetry | undefined): Tracer {
  return t?.tracer ?? trace.getTracer(TRACER_NAME);
}

/** Start a span, or undefined if the tracer fails. */
function start(t: Telemetry | undefined, name: string, kind: SpanKind, attributes: Record<string, string>): Span | undefined {
  try {
    return tracerOf(t).startSpan(name, { kind, attributes }, context.active());
  } catch {
    return undefined;
  }
}

/** Run `fn` with `span` as the active span, so writes inside a tool call are its children. */
function within<T>(span: Span | undefined, fn: () => T): T {
  if (!span) return fn();
  let ctx;
  try {
    ctx = trace.setSpan(context.active(), span);
  } catch {
    return fn();
  }
  return context.with(ctx, fn);
}

/** Set the outcome on a span and end it; a span that throws is dropped quietly. */
function finish(span: Span | undefined, attributes: Record<string, string | number>, errorCode: string | undefined): void {
  if (!span) return;
  try {
    span.setAttributes(attributes);
    if (errorCode === undefined) span.setStatus({ code: SpanStatusCode.OK });
    else {
      span.setAttribute(SPAN_ATTR.errorCode, errorCode);
      span.setStatus({ code: SpanStatusCode.ERROR, message: errorCode });
    }
  } catch {
    // Observation only: the span still ends below.
  }
  try {
    span.end();
  } catch {
    // Observation only.
  }
}

/**
 * Run one board write (`run` returns the core's response) inside an
 * INTERNAL span `caravanserai.board.<op>`, and count it. Operations that do
 * not write (reads, home records) run as they are.
 */
export function traceWrite(t: Telemetry | undefined, board: string | undefined, op: string, run: () => Json): Json {
  if (!isWriteOp(op)) return run();
  const attributes: Record<string, string> = { [SPAN_ATTR.op]: op };
  const id = boardAttr(board);
  if (id) attributes[SPAN_ATTR.board] = id;
  const span = start(t, `caravanserai.board.${op}`, SpanKind.INTERNAL, attributes);
  let res: Json | undefined;
  try {
    res = within(span, run);
    return res;
  } finally {
    observe(t?.metrics, (m) => m.write(op, res));
    const end = writeOutcome(res);
    const done: Record<string, string | number> = { [SPAN_ATTR.status]: end?.outcome ?? "none" };
    if (end?.seq !== undefined) done[SPAN_ATTR.seq] = end.seq;
    const code = end?.outcome === "failed" ? "host_error" : end?.code && (ERROR_CODES.includes(end.code) ? end.code : "other");
    finish(span, done, code);
  }
}

/** Section 10 codes whose HTTP status is 401, 403 or 429: the call was denied, not wrong. */
const DENIED = new Set(["unauthenticated", "sender_mismatch", "no_edge", "approval_denied", "role_denied", "not_holder", "rate_limited"]);

/** A tool result's status and error code, as Reliquary-TC labels a tool call. */
export function toolOutcome(result: { structuredContent: Json; isError?: true } | undefined): {
  status: "ok" | "denied" | "error";
  code?: string;
} {
  if (result === undefined) return { status: "error", code: "host_error" };
  if (result.isError !== true) return { status: "ok" };
  const raw = result.structuredContent.error;
  const code = typeof raw === "string" ? (ERROR_CODES.includes(raw) ? raw : "other") : "host_error";
  return { status: DENIED.has(code) ? "denied" : "error", code };
}

/**
 * Run one MCP tool call inside a SERVER span `caravanserai.<tool>`, and
 * count it with its latency. A throw (a host failure) is recorded as
 * `error` with code `host_error` and rethrown. `run` tells `waited` how long
 * the host held the call for a delivery (hold.ts). The latency leaves that
 * out, so a call that waits as it was asked to is not a slow one.
 */
export async function traceTool<R extends { structuredContent: Json; isError?: true }>(
  t: Telemetry | undefined,
  tool: string,
  args: unknown,
  run: (waited: (ms: number) => void) => Promise<R>,
): Promise<R> {
  const started = performance.now();
  let held = 0;
  const known = (TOOL_LABELS as readonly string[]).includes(tool) ? tool : "unknown";
  const attributes: Record<string, string> = { [SPAN_ATTR.tool]: known };
  const a = (args ?? {}) as { board?: unknown; envelope?: unknown };
  const id = boardAttr(a.board) ?? boardAttr((a.envelope as { board?: unknown } | null | undefined)?.board);
  if (id) attributes[SPAN_ATTR.board] = id;
  const span = start(t, `caravanserai.${known}`, SpanKind.SERVER, attributes);
  let result: R | undefined;
  try {
    result = await within(span, () => run((ms) => void (held += ms)));
    return result;
  } finally {
    const ms = performance.now() - started - held;
    const end = toolOutcome(result);
    observe(t?.metrics, (m) => m.toolCall(tool, end.status, ms / 1000));
    finish(span, { [SPAN_ATTR.status]: end.status, [SPAN_ATTR.durationMs]: Math.round(ms), ...(held > 0 && { [SPAN_ATTR.heldMs]: Math.round(held) }) }, end.code);
  }
}
