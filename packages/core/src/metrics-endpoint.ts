// The optional Prometheus scrape endpoint for the Bun host (THE-1935), after
// Reliquary-TC's (packages/server/src/metrics/endpoint.ts there):
//
// - Off by default. Nothing listens until the operator calls serveMetrics,
//   and `bind` has no default: the operator names the address.
// - Its own listener, never a route on the MCP server, so the board's public
//   address does not serve it.
// - A non-loopback bind needs a scrape token; without one it is refused at
//   start-up. A loopback bind cannot tell a local scraper from a caller a
//   tunnel or reverse proxy relays, so a token, once set, is checked on
//   every bind.
// - On a loopback bind the Host header must name a loopback host, the bind
//   address or one of `allowedHosts`, so a browser page cannot read it
//   through DNS rebinding.
// - Every series is process-wide with closed label sets (metrics.ts): no
//   token, agent id or other secret can appear in the exposition.
//
// Bun only (Bun.serve, node:crypto). The Durable Object host has no scrape
// endpoint; see packages/worker/README.md.

import { createHash, timingSafeEqual } from "node:crypto";
import type { Metrics } from "./metrics";
import { badUrl } from "./request";

export interface MetricsEndpointOptions {
  /** The recorder to expose, usually `BoardHost.metrics`. */
  metrics: Pick<Metrics, "metrics" | "contentType">;
  /** The address to listen on. Required: there is no default bind. */
  bind: string;
  /** The port. Default 9464, the Prometheus exporter default Reliquary-TC uses too; 0 picks a free one. */
  port?: number;
  /**
   * A bearer token every scrape must present. Required when `bind` is not a
   * loopback address. Keep it apart from every agent token: it grants only
   * the scrape.
   */
  token?: string;
  /** Extra Host header names a loopback bind accepts (the name a tunnel forwards). */
  allowedHosts?: readonly string[];
}

export const DEFAULT_METRICS_PORT = 9464;

/** Whether `host` (no port) names this machine's loopback interface. */
export function isLoopback(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

/** The host part of a Host header value. */
function hostOnly(header: string): string {
  if (header.startsWith("[")) return header.slice(0, header.indexOf("]") + 1);
  const colon = header.lastIndexOf(":");
  return colon > 0 && header.indexOf(":") === colon ? header.slice(0, colon) : header;
}

/** A host name as compared: lowercase, no port, no IPv6 brackets. */
export function hostName(value: string): string {
  return hostOnly(value.trim()).toLowerCase().replace(/^\[(.*)\]$/, "$1");
}

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

function check(options: MetricsEndpointOptions): void {
  if (typeof options.bind !== "string" || options.bind.trim() === "") {
    throw new Error("the metrics endpoint needs an explicit bind address");
  }
  if (options.token !== undefined && options.token.length === 0) throw new Error("the metrics token must not be empty");
  // The Authorization header carries the token as one run of non-space
  // characters; a token read from a file with a trailing newline could
  // otherwise never match.
  if (options.token !== undefined && !/^\S+$/.test(options.token)) {
    throw new Error("the metrics token must not contain whitespace");
  }
  if (!isLoopback(options.bind) && options.token === undefined) {
    throw new Error(`the metrics endpoint refuses the non-loopback bind ${options.bind} without a scrape token`);
  }
}

/**
 * The fetch handler behind serveMetrics: `GET /metrics` and nothing else.
 * Exported for tests and for a deployment that runs its own listener; it
 * applies the same checks.
 */
export function metricsHandler(options: MetricsEndpointOptions): (req: Request) => Response {
  check(options);
  const expected = options.token === undefined ? undefined : digest(options.token);
  const guardHost = isLoopback(options.bind);
  // Entries are compared as the Host header is: a port or brackets in an
  // entry are ignored.
  const allowed = new Set([options.bind, ...(options.allowedHosts ?? [])].map(hostName));
  return (req) => {
    const url = URL.parse(req.url);
    if (!url) return badUrl();
    if (url.pathname !== "/metrics") return new Response("not found", { status: 404 });
    if (req.method !== "GET") return new Response("method not allowed", { status: 405, headers: { allow: "GET" } });
    if (guardHost) {
      const host = hostName(req.headers.get("host") ?? url.host);
      if (!isLoopback(host) && !allowed.has(host)) return new Response("forbidden: host not allowed", { status: 403 });
    }
    if (expected) {
      const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(req.headers.get("authorization") ?? "");
      // Compared as digests: equal length, constant time, and the token's
      // length is not leaked.
      if (!m || !timingSafeEqual(digest(m[1]!), expected)) {
        return new Response("unauthorized", { status: 401, headers: { "www-authenticate": 'Bearer realm="metrics"' } });
      }
    }
    return new Response(options.metrics.metrics(), {
      status: 200,
      headers: { "content-type": options.metrics.contentType, "cache-control": "no-store" },
    });
  };
}

/**
 * Start the scrape endpoint on its own listener. Throws, before listening,
 * on a missing bind or a non-loopback bind without a token. Stop it with
 * the returned server's `stop()`.
 */
export function serveMetrics(options: MetricsEndpointOptions): ReturnType<typeof Bun.serve> {
  const fetch = metricsHandler(options);
  // An error page would show source code to whoever caused it.
  return Bun.serve({ hostname: options.bind, port: options.port ?? DEFAULT_METRICS_PORT, fetch, development: false });
}
