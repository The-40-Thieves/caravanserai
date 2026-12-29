// The OAuth protected resource metadata of a Bun host's MCP endpoints.

import { discoverOAuthProtectedResourceMetadata, type OAuthClientProvider, selectResourceURL } from "@modelcontextprotocol/sdk/client/auth.js";
import { describe, expect, test } from "bun:test";
import { resourceMetadataHandler, resourceMetadataUrl } from "../src/resource-metadata";

const BOARD = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ORIGIN = "https://a.test";
const MCP = `${ORIGIN}/boards/${BOARD}/mcp`;
const ISSUER = "https://issuer.test";
const DOCUMENT = {
  resource: MCP,
  authorization_servers: [ISSUER],
  bearer_methods_supported: ["header"],
  resource_name: `caravanserai board ${BOARD}`,
};

const handle = resourceMetadataHandler({ origin: ORIGIN, authorizationServers: [ISSUER] });
const ask = (url: string, method = "GET") => handle(new Request(url, { method }));

describe("resource metadata", () => {
  test("the document names the MCP endpoint at the configured origin, whatever hostname is asked", async () => {
    const url = resourceMetadataUrl(MCP);
    expect(url).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/boards/${BOARD}/mcp`);
    for (const at of [url, url.replace(ORIGIN, "http://127.0.0.1:8787"), url.replace(ORIGIN, "https://evil.test"), `${url}?x=1`]) {
      const res = ask(at)!;
      expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control")]).toEqual([200, "application/json", "no-store"]);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(await res.json()).toEqual(DOCUMENT);
    }
  });

  test("the MCP SDK's client finds the issuer in it, and asks for the endpoint's address", async () => {
    const fetchFn = async (url: string | URL) => ask(String(url)) ?? new Response(null, { status: 404 });
    const meta = await discoverOAuthProtectedResourceMetadata(MCP, {}, fetchFn);
    expect(meta.authorization_servers).toEqual([ISSUER]);
    expect(String(await selectResourceURL(MCP, {} as OAuthClientProvider, meta))).toBe(MCP);
  });

  test("any other path is not its own", () => {
    const at = `${ORIGIN}/.well-known/oauth-protected-resource`;
    for (const url of [at, `${at}/boards/${BOARD}`, `${at}/boards/${BOARD}/a2a`, `${at}/boards/${BOARD}/mcp/`, `${at}/boards/nope/mcp`, `${at}/mcp`, MCP]) {
      expect([url, ask(url)]).toEqual([url, undefined]);
    }
  });

  test("HEAD has no body, OPTIONS answers a browser's preflight, and other methods get 405", async () => {
    const url = resourceMetadataUrl(MCP);
    const head = ask(url, "HEAD")!;
    expect([head.status, head.headers.get("content-type"), await head.text()]).toEqual([200, "application/json", ""]);
    const preflight = ask(url, "OPTIONS")!;
    expect([preflight.status, preflight.headers.get("access-control-allow-origin"), preflight.headers.get("access-control-allow-headers")]).toEqual([204, "*", "*"]);
    const post = ask(url, "POST")!;
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD, OPTIONS"]);
    expect(await post.json()).toMatchObject({ error: "method_not_allowed" });
  });

  test("scopes are published only if there are some, and later changes to the options change nothing", async () => {
    const options = { origin: `${ORIGIN}/`, authorizationServers: [ISSUER], requiredScopes: ["board"] };
    const scoped = resourceMetadataHandler(options);
    options.authorizationServers.push("https://evil.test");
    options.requiredScopes.push("more");
    expect(await scoped(new Request(resourceMetadataUrl(MCP)))!.json()).toEqual({ ...DOCUMENT, scopes_supported: ["board"] });
  });

  test("an address that is not in its normal form throws, and the error says how to write it", () => {
    for (const origin of ["https://A.test", "https://a.test:443", "https://a.test:443/", "HTTPS://a.test"]) {
      const written = origin.endsWith("/") ? `${ORIGIN}/` : ORIGIN;
      expect(() => resourceMetadataHandler({ origin, authorizationServers: [ISSUER] })).toThrow(new TypeError(`origin must be written as ${written}`));
    }
    for (const at of ["https://A.test", "https://a.test:443"]) {
      expect(() => resourceMetadataUrl(`${at}/boards/${BOARD}/mcp`)).toThrow(new TypeError(`resource must be written as ${MCP}`));
    }
    expect(() => resourceMetadataHandler({ origin: "https://a.test:8443", authorizationServers: [ISSUER] })).not.toThrow();
  });

  test("bad options throw", () => {
    const make = (options: Partial<Parameters<typeof resourceMetadataHandler>[0]>) => () => resourceMetadataHandler({ origin: ORIGIN, authorizationServers: [ISSUER], ...options });
    for (const origin of ["http://a.test", "https://a.test/x", "https://u@a.test", "https://a.test?x", "a.test", ""]) expect(make({ origin })).toThrow(TypeError);
    for (const authorizationServers of [[], ["issuer.test"], ["http://issuer.test"], [ISSUER, "https://issuer.test/#x"]]) expect(make({ authorizationServers })).toThrow(TypeError);
    for (const local of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"]) expect(make({ origin: local, authorizationServers: [local] })).not.toThrow();
    expect(() => resourceMetadataUrl("http://a.test/mcp")).toThrow(TypeError);
    expect(resourceMetadataUrl("https://a.test")).toBe("https://a.test/.well-known/oauth-protected-resource");
  });
});
