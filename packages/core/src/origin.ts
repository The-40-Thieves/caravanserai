// The check of a request's Origin, which browsers send, for the MCP, A2A and
// wake endpoints of both hosts. No Bun or Workers APIs.

/** The hostnames whose pages pass when no list is given. */
export const LOCAL_ORIGINS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/**
 * Why a request from a page whose Origin is not in `allowed` is refused, or
 * undefined when it passes, as one without an Origin does. A page that got a
 * name of its own to point here (DNS rebinding) sends that name as its Origin,
 * so it is refused too.
 */
export function refusedOrigin(req: Request, allowed: readonly string[]): string | undefined {
  const origin = req.headers.get("origin");
  if (!origin) return undefined;
  const url = URL.parse(origin);
  if (!url || url.hostname === "") return `Invalid Origin header: ${origin}`;
  if (allowed.includes(url.hostname)) return undefined;
  if (!/^https?:$/.test(url.protocol) && allowed.includes(`${url.protocol}//*`)) return undefined;
  return `Invalid Origin: ${url.hostname}`;
}

/** The MCP endpoint's 403: a JSON-RPC error, with the status and body of the MCP SDK's own check. */
export function originRpcError(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status: 403 });
}

/** The 403 of the other endpoints. */
export function originError(message: string): Response {
  return Response.json({ error: "invalid_origin", message }, { status: 403 });
}
