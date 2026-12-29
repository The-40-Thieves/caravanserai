// Metrics, the scrape endpoint and spans (THE-1935). The registry and the
// endpoint run without wasm; the host checks need the release wasm build.

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attributes, Span, SpanOptions, SpanStatus, Tracer } from "@opentelemetry/api";
import { BoardHost, type WakeSocket } from "../src/host";
import { mcpHandler } from "../src/mcp";
import { ERROR_CODES, Metrics, OTHER, Registry, TOOL_LABELS, writeOutcome } from "../src/metrics";
import { isLoopback, metricsHandler, serveMetrics } from "../src/metrics-endpoint";
import { SPAN_ATTR, toolOutcome, traceWrite } from "../src/telemetry";
import { callTool, TOOL_NAMES, type ToolHost } from "../src/tools";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

/** A span that keeps what is set on it. */
interface Recorded {
  name: string;
  kind: number | undefined;
  attributes: Attributes;
  status?: SpanStatus;
  ended: boolean;
  events: number;
}

/** A tracer that records spans: the API's interfaces, no SDK. */
function recordingTracer(): { tracer: Tracer; spans: Recorded[] } {
  const spans: Recorded[] = [];
  const tracer = {
    startSpan(name: string, options: SpanOptions = {}): Span {
      const r: Recorded = { name, kind: options.kind, attributes: { ...options.attributes }, ended: false, events: 0 };
      spans.push(r);
      const span: Span = {
        spanContext: () => ({ traceId: "0".repeat(31) + "1", spanId: "0".repeat(15) + "1", traceFlags: 1 }),
        setAttribute: (k, v) => {
          if (v !== undefined) r.attributes[k] = v;
          return span;
        },
        setAttributes: (a) => {
          Object.assign(r.attributes, a);
          return span;
        },
        addEvent: () => {
          r.events++;
          return span;
        },
        addLink: () => span,
        addLinks: () => span,
        setStatus: (s) => {
          r.status = s;
          return span;
        },
        updateName: (n) => {
          r.name = n;
          return span;
        },
        end: () => {
          r.ended = true;
        },
        isRecording: () => true,
        recordException: () => {
          r.events++;
        },
      };
      return span;
    },
    startActiveSpan() {
      throw new Error("not used");
    },
  } as unknown as Tracer;
  return { tracer, spans };
}

describe("metrics registry", () => {
  test("writes the Prometheus text format, with escaping and cumulative buckets", () => {
    const r = new Registry();
    const c = r.counter("t_calls_total", "Calls.\nSecond line \\ here.", { kind: ["a", 'b"q'] });
    c.inc({ kind: "a" });
    c.inc({ kind: "a" }, 2);
    c.inc({ kind: 'b"q' });
    c.inc({ kind: "a" }, -5); // ignored: counters only go up
    r.counter("t_zero_total", "Never counted.");
    const g = r.gauge("t_open", "Open things.");
    g.source(() => 2);
    const three = () => 3;
    g.source(three);
    // The same reader twice counts twice; one remover takes away one.
    const again = g.source(three);
    expect(g.get()).toBe(8);
    again();
    g.source(() => {
      throw new Error("broken source");
    });
    const h = r.histogram("t_seconds", "Durations.", { op: ["x"] }, [0.1, 1]);
    h.observe({ op: "x" }, 0.05);
    h.observe({ op: "x" }, 0.5);
    h.observe({ op: "x" }, 5);
    expect(r.metrics()).toBe(
      [
        "# HELP t_calls_total Calls.\\nSecond line \\\\ here.",
        "# TYPE t_calls_total counter",
        't_calls_total{kind="a"} 3',
        't_calls_total{kind="b\\"q"} 1',
        "# HELP t_zero_total Never counted.",
        "# TYPE t_zero_total counter",
        "t_zero_total 0",
        "# HELP t_open Open things.",
        "# TYPE t_open gauge",
        "t_open 5",
        "# HELP t_seconds Durations.",
        "# TYPE t_seconds histogram",
        't_seconds_bucket{op="x",le="0.1"} 1',
        't_seconds_bucket{op="x",le="1"} 2',
        't_seconds_bucket{op="x",le="+Inf"} 3',
        't_seconds_sum{op="x"} 5.55',
        't_seconds_count{op="x"} 3',
        "",
      ].join("\n"),
    );
  });

  test("a label value outside its closed set is counted as other", () => {
    const r = new Registry();
    const c = r.counter("t_total", "x", { tool: ["send"] });
    c.inc({ tool: "send" });
    c.inc({ tool: "01JF3Q2Z8X5V7W9Y0A1B2C3D4E" });
    c.inc({ tool: "alice" });
    expect(c.get({ tool: OTHER })).toBe(2);
    expect(r.metrics()).not.toContain("alice");
  });

  test("names are checked and registered once", () => {
    const r = new Registry();
    expect(() => r.counter("bad name", "x")).toThrow(/not valid/);
    expect(() => r.counter("t_total", "x", { le: ["1"] })).toThrow(/not valid/);
    r.counter("t_total", "x");
    expect(() => r.counter("t_total", "x")).toThrow(/twice/);
    expect(() => r.histogram("t_h", "x", {}, [1, 1])).toThrow(/increasing/);
  });

  test("the closed sets match the spec: the eleven tools and the section 10 codes", () => {
    expect([...TOOL_LABELS]).toEqual([...TOOL_NAMES]);
    expect(ERROR_CODES).toHaveLength(30);
    expect(ERROR_CODES).toContain("stale_lease");
  });

  test("a write's outcome comes from the core's response", () => {
    expect(writeOutcome(undefined)).toEqual({ outcome: "failed" });
    expect(writeOutcome({ host_error: "disk" })).toEqual({ outcome: "failed" });
    expect(writeOutcome({ error: "no_edge", message: "m" })).toEqual({ outcome: "refused", code: "no_edge" });
    expect(writeOutcome({ duplicate: "{}" })).toEqual({ outcome: "duplicate" });
    expect(writeOutcome({ expire_first: "T1" })).toBeUndefined();
    expect(writeOutcome({ ok: null })).toBeUndefined();
    expect(writeOutcome({ ok: { receipt: "{}", seq: 4 } })).toEqual({ outcome: "committed", seq: 4 });
    expect(writeOutcome({ ok: {} })).toEqual({ outcome: "applied" });
  });

  test("a tool call is ok, denied (401, 403 and 429 classes) or error", () => {
    expect(toolOutcome({ structuredContent: {} })).toEqual({ status: "ok" });
    expect(toolOutcome({ isError: true, structuredContent: { error: "no_edge" } })).toEqual({ status: "denied", code: "no_edge" });
    expect(toolOutcome({ isError: true, structuredContent: { error: "rate_limited" } })).toEqual({ status: "denied", code: "rate_limited" });
    expect(toolOutcome({ isError: true, structuredContent: { error: "stale_lease" } })).toEqual({ status: "error", code: "stale_lease" });
    expect(toolOutcome({ isError: true, structuredContent: { error: "made up" } })).toEqual({ status: "error", code: "other" });
    expect(toolOutcome(undefined)).toEqual({ status: "error", code: "host_error" });
  });
});

describe("metrics endpoint", () => {
  const metrics = new Metrics();
  metrics.writes.inc({ op: "send", outcome: "committed" });

  test("needs an explicit bind, and a token on any non-loopback bind", () => {
    expect(() => metricsHandler({ metrics, bind: "" })).toThrow(/explicit bind/);
    expect(() => metricsHandler({ metrics, bind: "0.0.0.0" })).toThrow(/non-loopback bind 0.0.0.0 without a scrape token/);
    expect(() => metricsHandler({ metrics, bind: "10.0.0.5" })).toThrow(/without a scrape token/);
    expect(() => metricsHandler({ metrics, bind: "127.0.0.1", token: "" })).toThrow(/empty/);
    expect(() => metricsHandler({ metrics, bind: "0.0.0.0", token: "scrape-secret" })).not.toThrow();
    expect(() => serveMetrics({ metrics, bind: "0.0.0.0", port: 0 })).toThrow(/without a scrape token/);
    expect(() => serveMetrics({ metrics, bind: "0.0.0.0", port: 0, token: "secret\n" })).toThrow(/whitespace/);
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("[::1]")).toBe(true);
    expect(isLoopback("localhost")).toBe(true);
    expect(isLoopback("127.0.0.1.evil.test")).toBe(false);
  });

  test("serves GET /metrics only, and guards the Host header on a loopback bind", async () => {
    const handle = metricsHandler({ metrics, bind: "127.0.0.1", allowedHosts: ["metrics.internal"] });
    const get = (path: string, host: string, method = "GET") =>
      handle(new Request(`http://127.0.0.1:9464${path}`, { method, headers: { host } }));
    const ok = get("/metrics", "127.0.0.1:9464");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(await ok.text()).toContain('caravanserai_writes_total{op="send",outcome="committed"} 1');
    expect(get("/metrics", "localhost:9464").status).toBe(200);
    expect(get("/metrics", "[::1]:9464").status).toBe(200);
    expect(get("/metrics", "metrics.internal").status).toBe(200);
    // Entries with a port or an unbracketed IPv6 address match as the header does.
    const tunnel = metricsHandler({ metrics, bind: "127.0.0.1", allowedHosts: ["Tunnel.example.com:8443", "fd00::1"] });
    const via = (host: string) => tunnel(new Request("http://127.0.0.1:9464/metrics", { headers: { host } })).status;
    expect(via("tunnel.example.com")).toBe(200);
    expect(via("tunnel.example.com:8443")).toBe(200);
    expect(via("[fd00::1]:9464")).toBe(200);
    expect(via("other.example.com")).toBe(403);
    // A page on another name, resolved to 127.0.0.1 by DNS rebinding.
    expect(get("/metrics", "attacker.test:9464").status).toBe(403);
    expect(get("/", "127.0.0.1").status).toBe(404);
    expect(get("/metrics", "127.0.0.1", "POST").status).toBe(405);
  });

  test("a scrape token is checked on every bind, loopback included", async () => {
    const handle = metricsHandler({ metrics, bind: "127.0.0.1", token: "scrape-secret" });
    const get = (auth?: string) =>
      handle(new Request("http://127.0.0.1/metrics", { headers: { host: "127.0.0.1", ...(auth && { authorization: auth }) } }));
    expect(get().status).toBe(401);
    expect(get("Bearer wrong").status).toBe(401);
    expect(get("Basic scrape-secret").status).toBe(401);
    const ok = get("Bearer scrape-secret");
    expect(ok.status).toBe(200);
    // The token never appears in what is served.
    expect(await ok.text()).not.toContain("scrape-secret");
  });

  test("serveMetrics listens where it is told, and only there", async () => {
    const server = serveMetrics({ metrics, bind: "127.0.0.1", port: 0 });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/metrics`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("# TYPE caravanserai_mcp_request_duration_seconds histogram");
    } finally {
      server.stop(true);
    }
  });
});

const TOKENS: Record<string, string> = { "tok-alice-secret": "alice", "tok-bob-secret": "bob" };
const EDGES = new Set(
  [["alice", "bob", "message"], ...["card.create", "card.claim"].map((k) => ["alice", "@board", k])].map((e) => e.join("\u0000")),
);

test("the time a call was held for a delivery is no part of its latency", async () => {
  let clock = 0;
  const now = spyOn(performance, "now").mockImplementation(() => clock);
  try {
    const metrics = new Metrics();
    const { tracer, spans } = recordingTracer();
    const host = {
      telemetry: { metrics, tracer },
      async inbox(_board: string, _agent: string, _limit: unknown, wait: { waited?: (ms: number) => void } | undefined) {
        clock += 20;
        if (wait) {
          clock += 40_000;
          wait.waited!(40_000);
        }
        return { ok: { cursor: 0, items: [] } };
      },
    } as unknown as ToolHost;
    const board = "01JABCDEFGHJKMNPQRSTVWXYZ0";
    await callTool(host, "alice", "inbox", { board, wait_ms: 50_000 });
    await callTool(host, "alice", "inbox", { board });
    expect(metrics.metrics()).toContain('caravanserai_mcp_request_duration_seconds_sum{tool="inbox"} 0.04\n');
    expect(spans.map((s) => [s.attributes[SPAN_ATTR.durationMs], s.attributes[SPAN_ATTR.heldMs]])).toEqual([
      [20, 40_000],
      [20, undefined],
    ]);
  } finally {
    now.mockRestore();
  }
});

describe.skipIf(!present)("host telemetry", () => {
  let dir: string;
  let host: BoardHost;
  let board: string;
  let now = 1_797_000_000_000;
  const { tracer, spans } = recordingTracer();
  const metrics = new Metrics();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "caravanserai-telemetry-"));
    host = await BoardHost.start({
      dir,
      wasm: readFileSync(WASM),
      policy: () => ({
        now: () => now,
        edge: (s, r, a) => EDGES.has([s, r, a].join("\u0000")),
        admit: () => undefined,
        approve: () => ({ approval: "allow" }),
      }),
      metrics,
      tracer,
      timers: { set: () => 0, clear: () => undefined },
    });
    board = (await host.create()).board;
  });

  afterAll(async () => {
    await host?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const message = (id: string) => ({ v: 1, board, message_id: id, recipient: "bob", kind: "message", payload: { secret: "payload-text" } });

  test("writes are counted by outcome and code, and traced with no caller data", async () => {
    expect(host.metrics).toBe(metrics);
    spans.length = 0;
    await host.send("alice", message("m1"));
    await host.send("alice", message("m1")); // duplicate
    await host.send("bob", message("m2")); // no bob -> bob edge: refused
    expect(metrics.writes.get({ op: "send", outcome: "committed" })).toBe(1);
    expect(metrics.writes.get({ op: "send", outcome: "duplicate" })).toBe(1);
    expect(metrics.writes.get({ op: "send", outcome: "refused" })).toBe(1);
    expect(metrics.refusals.get({ op: "send", code: "no_edge" })).toBe(1);
    expect(metrics.receipts.get({})).toBe(1);
    expect(metrics.writes.get({ op: "init", outcome: "applied" })).toBe(1);

    const sends = spans.filter((s) => s.name === "caravanserai.board.send");
    expect(sends.map((s) => s.attributes[SPAN_ATTR.status])).toEqual(["committed", "duplicate", "refused"]);
    expect(sends[0]!.attributes).toEqual({
      [SPAN_ATTR.op]: "send",
      [SPAN_ATTR.board]: board,
      [SPAN_ATTR.status]: "committed",
      [SPAN_ATTR.seq]: 1,
    });
    expect(sends[2]!.attributes[SPAN_ATTR.errorCode]).toBe("no_edge");
    expect(sends[2]!.status).toEqual({ code: 2, message: "no_edge" });
    expect(sends.every((s) => s.ended && s.kind === 0 && s.events === 0)).toBe(true);
    // Reads (cascade drains, inbox) are not spans of their own beyond the write ops.
    expect(spans.some((s) => s.name.includes("inbox") || s.name.includes("cascades_queued"))).toBe(false);
    const all = JSON.stringify(spans);
    for (const leak of ["alice", "bob", "m1", "payload-text"]) expect(all).not.toContain(leak);
  });

  test("lease expiries and the cascade queue are counted", async () => {
    const card = (id: string, kind: string, c: Record<string, unknown>, payload: Record<string, unknown>) =>
      host.send("alice", { v: 1, board, message_id: id, recipient: "@board", kind, card: c, payload });
    await card("c1", "card.create", { id: "T1" }, { title: "t", owner: "alice" });
    await card("c2", "card.claim", { id: "T1", generation: 1 }, { lease_ms: 1_000 });
    now += 5_000;
    await host.sweep(board);
    expect(metrics.leaseExpiries.get({ outcome: "committed" })).toBe(1);
    expect(metrics.writes.get({ op: "expire", outcome: "committed" })).toBe(1);
    expect(metrics.cascades.get({ outcome: "failed" })).toBe(0);
  });

  test("wake events are counted as published and delivered; open sockets are a gauge", async () => {
    const frames: string[] = [];
    const socket: WakeSocket = { send: (f: string) => void frames.push(f), close: () => undefined };
    expect(await host.openWake(board, "bob", socket, undefined)).toBeUndefined();
    expect(metrics.wakeSockets.get()).toBe(1);
    const published = metrics.wakePublished.get({});
    const delivered = metrics.wakeDelivered.get({});
    await host.send("alice", message("m3"));
    expect(metrics.wakePublished.get({})).toBe(published + 1);
    expect(metrics.wakeDelivered.get({})).toBe(delivered + 1);
    host.closeWake(board, "bob", socket);
    expect(metrics.wakeSockets.get()).toBe(0);
  });

  test("MCP tool calls are counted with latency and traced as SERVER spans", async () => {
    spans.length = 0;
    const handle = mcpHandler({ host, authenticate: (t) => TOKENS[t] });
    const call = (token: string, name: string, args: unknown) =>
      handle(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        }),
      );
    expect((await call("tok-alice-secret", "inbox", { board })).status).toBe(200);
    expect((await call("tok-bob-secret", "send", { envelope: { ...message("m9"), recipient: "alice" } })).status).toBe(200);
    expect(metrics.toolCalls.get({ tool: "inbox", status: "ok" })).toBe(1);
    expect(metrics.toolCalls.get({ tool: "send", status: "denied" })).toBe(1);
    expect(metrics.toolDuration.count({ tool: "inbox" })).toBe(1);

    const tools = spans.filter((s) => s.kind === 1);
    expect(tools.map((s) => s.name)).toEqual(["caravanserai.inbox", "caravanserai.send"]);
    expect(tools[0]!.attributes).toMatchObject({ [SPAN_ATTR.tool]: "inbox", [SPAN_ATTR.board]: board, [SPAN_ATTR.status]: "ok" });
    expect(typeof tools[0]!.attributes[SPAN_ATTR.durationMs]).toBe("number");
    expect(tools[1]!.attributes).toMatchObject({ [SPAN_ATTR.status]: "denied", [SPAN_ATTR.errorCode]: "no_edge" });

    // An unknown tool name is bounded too, in the span and the counter.
    await callTool(host, "alice", "exfiltrate", {});
    expect(spans.at(-1)!.name).toBe("caravanserai.unknown");
    expect(metrics.toolCalls.get({ tool: "other", status: "error" })).toBe(1);

    // Neither the exposition nor any span carries a token, an agent or a message id.
    const exposed = metrics.metrics();
    const traced = JSON.stringify(spans);
    for (const leak of ["tok-alice-secret", "tok-bob-secret", "alice", "bob", "m9", "exfiltrate", board]) {
      expect(exposed).not.toContain(leak);
    }
    for (const leak of ["tok-alice-secret", "tok-bob-secret", "alice", "bob", "m9", "exfiltrate"]) {
      expect(traced).not.toContain(leak);
    }
  });

  test("a span whose attributes throw is still ended", () => {
    const { tracer, spans } = recordingTracer();
    const throwing = {
      ...tracer,
      startSpan: (name: string, options?: SpanOptions) => {
        const span = tracer.startSpan(name, options);
        span.setAttributes = () => {
          throw new Error("exporter down");
        };
        return span;
      },
    } as unknown as Tracer;
    expect(traceWrite({ tracer: throwing }, undefined, "send", () => ({ ok: {} }))).toEqual({ ok: {} });
    expect(spans).toHaveLength(1);
    expect(spans[0]!.ended).toBe(true);
  });

  test("a tracer or recorder that throws never fails a write", async () => {
    const broken = {
      startSpan() {
        throw new Error("tracer down");
      },
    } as unknown as Tracer;
    const brokenMetrics = new Metrics();
    brokenMetrics.write = () => {
      throw new Error("recorder down");
    };
    const d = mkdtempSync(join(tmpdir(), "caravanserai-telemetry-"));
    const h = await BoardHost.start({
      dir: d,
      wasm: readFileSync(WASM),
      policy: () => ({ now: () => now, edge: () => true, admit: () => undefined, approve: () => ({ approval: "allow" }) }),
      metrics: brokenMetrics,
      tracer: broken,
    });
    try {
      const { board: b } = await h.create();
      expect(await h.send("alice", { ...message("x1"), board: b })).toHaveProperty("ok.seq", 1);
      const r = await callTool(h, "alice", "inbox", { board: b });
      expect(r.isError).toBeUndefined();
    } finally {
      await h.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});
