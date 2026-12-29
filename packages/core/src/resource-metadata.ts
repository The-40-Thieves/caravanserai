// The OAuth protected resource metadata (RFC 9728) of the boards' MCP
// endpoints, for a Bun host whose tokens come from an OAuth issuer: a client
// that signs in with OAuth reads it to find that issuer. The Durable Object
// host publishes its own (packages/worker/src/worker.ts).

import { badUrl } from "./request";

const WELL_KNOWN = "/.well-known/oauth-protected-resource";
const PATH = /^\/\.well-known\/oauth-protected-resource(\/boards\/([0-9A-HJKMNP-TV-Z]{26})\/mcp)$/;
const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface ResourceMetadataOptions {
  /**
   * This server's public origin, `https://{host}`: the one in the boards'
   * locators. It is never taken from a request. In lower case and with no
   * default port, since a client asks for a token for exactly this address.
   */
  origin: string;
  /** Issuers of tokens for the boards. At least one. */
  authorizationServers: readonly string[];
  /** Scopes a client asks for first (published, not enforced). */
  requiredScopes?: readonly string[];
}

/** `value` as a URL that is https, or http on a loopback host, with no user, query or fragment. */
function address(value: string, what: string): URL {
  const url = URL.parse(value);
  const safe = url && (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)));
  if (!safe || url.username || url.password || /[?#]/.test(value)) {
    throw new TypeError(`${what} must be an https URL (http only on a loopback host) with no user, query or fragment`);
  }
  return url;
}

/**
 * As `address`, for a value that becomes a token's audience. The token check
 * compares that as text, so another spelling of the same address (capital
 * letters, `:443`) would refuse every token, with no word of why.
 */
function audience(value: string, what: string): URL {
  const url = address(value, what);
  const written = value.endsWith("/") ? url.href : url.href.replace(/\/$/, "");
  if (value !== written) throw new TypeError(`${what} must be written as ${written}`);
  return url;
}

/** Where the metadata of `resource` is: RFC 9728 section 3.1 puts the well-known path before the resource's own. */
export function resourceMetadataUrl(resource: string): string {
  const url = audience(resource, "resource");
  return `${url.origin}${WELL_KNOWN}${url.pathname === "/" ? "" : url.pathname}`;
}

/**
 * A fetch handler for `GET` and `HEAD
 * /.well-known/oauth-protected-resource/boards/{board}/mcp`, with no token.
 * It answers undefined for any other path, so it composes with other
 * handlers. The document names `{origin}/boards/{board}/mcp` as the resource
 * and is open to pages of any origin. It does not say whether the board is
 * here. Give `mcpHandler` the same address as its `resource`, so that a 401
 * points to the document.
 *
 * Throws a TypeError for an issuer that is not an https URL (http only on a
 * loopback host), for an origin that is not one in its normal form, and when
 * there is no issuer: a client would then look for one at this server.
 */
export function resourceMetadataHandler(options: ResourceMetadataOptions): (req: Request) => Response | undefined {
  const at = audience(options.origin, "origin");
  if (at.pathname !== "/") throw new TypeError("origin must be an origin, https://{host}, with no path");
  const issuers = [...options.authorizationServers];
  if (issuers.length === 0) throw new TypeError("authorizationServers must name at least one issuer");
  for (const issuer of issuers) address(issuer, "an authorization server");
  const scopes = [...(options.requiredScopes ?? [])];
  const cors = { "access-control-allow-origin": "*" };
  return (req) => {
    const url = URL.parse(req.url);
    if (!url) return badUrl();
    const [, path, board] = PATH.exec(url.pathname) ?? [];
    if (path === undefined) return undefined;
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "GET, HEAD", "access-control-allow-headers": "*" } });
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return Response.json(
        { error: "method_not_allowed", message: `${req.method} is not allowed here` },
        { status: 405, headers: { ...cors, allow: "GET, HEAD, OPTIONS" } },
      );
    }
    const body = JSON.stringify({
      resource: `${at.origin}${path}`,
      authorization_servers: issuers,
      ...(scopes.length > 0 && { scopes_supported: scopes }),
      bearer_methods_supported: ["header"],
      resource_name: `caravanserai board ${board}`,
    });
    return new Response(req.method === "HEAD" ? null : body, { headers: { ...cors, "content-type": "application/json", "cache-control": "no-store" } });
  };
}
