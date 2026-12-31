// The example end to end, in local workerd: its own wrangler.jsonc under
// `wrangler dev`, with test values in `vars` and a stand-in for GitHub and for
// the apps' own servers (entry.ts). Needs the release wasm build and Node.

import { type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, partyline, startWrangler, WASM } from "../../../packages/worker/test/wrangler";
import { stop, whoami as call } from "./local";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

// Bun kills every child process when a test runs out of time: allow for a slow machine.
setDefaultTimeout(120_000);

const TEAM = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const OTHER = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
const TWO_BOARDS = { team: TEAM, other: OTHER };
const PEOPLE = [
  { github_id: 1001, agents: ["alice", "alice-review"] },
  { github_id: 1002, agents: ["bob"] },
];
const EDGES = [{ subject: "alice", action: "send:message", resource: "bob" }];

/** An app with a metadata document, and where it takes the person back to. */
const APP = "https://client.test/client.json";
const BACK = "https://client.test/callback";

const s256 = (text: string) => createHash("sha256").update(text).digest("base64url");
const decoded = (page: string) => page.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));

let addresses = 0;

/** Keeps cookies and follows no redirect. Each has an address of its own, for the limit on requests. */
class Browser {
  readonly address = `192.0.2.${++addresses}`;
  readonly #cookies = new Map<string, string>();

  async go(url: string, init: { method?: string; body?: string | URLSearchParams } = {}): Promise<Response> {
    const headers = new Headers({ "cf-connecting-ip": this.address });
    if (this.#cookies.size) headers.set("cookie", [...this.#cookies].map((pair) => pair.join("=")).join("; "));
    const response = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      if (/max-age=0/i.test(cookie)) this.#cookies.delete(name!);
      else this.#cookies.set(name!, value!);
    }
    return response;
  }

  post(url: string, form: Record<string, string>): Promise<Response> {
    return this.go(url, { method: "POST", body: new URLSearchParams(form) });
  }
}

describe.skipIf(!present)("the sign-in example in workerd", () => {
  let wrangler: Awaited<ReturnType<typeof startWrangler>>;
  let folder: string;
  let origin: string;

  const board = (id: string) => `${origin}/boards/${id}`;
  const tools = (id: string) => `${board(id)}/mcp`;

  /** The example's own config, with values of ours in `vars`. */
  function configure(vars: Record<string, unknown> = {}): void {
    const own = new URL("../wrangler.jsonc", import.meta.url);
    const config = Bun.JSONC.parse(readFileSync(own, "utf8")) as Record<string, unknown>;
    config.main = fileURLToPath(new URL("entry.ts", import.meta.url));
    config.vars = { ORIGIN: origin, BOARDS: TWO_BOARDS, PEOPLE, EDGES, GITHUB_CLIENT_ID: "test-client", GITHUB_CLIENT_SECRET: "test-only-github-secret", ...vars };
    writeFileSync(join(folder, "wrangler.json"), JSON.stringify(config));
  }

  /** Deploy other `vars`, and wait until `check` sees them. */
  async function redeploy(vars: Record<string, unknown>, check: () => Promise<boolean>): Promise<void> {
    configure(vars);
    const end = Date.now() + 30_000;
    while (!(await check().catch(() => false))) {
      if (Date.now() > end) throw new Error(`the new vars never came:\n${wrangler.log()}`);
      await Bun.sleep(100);
    }
  }

  beforeAll(async () => {
    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    folder = mkdtempSync(join(tmpdir(), "caravanserai-sign-in-"));
    configure();
    wrangler = await startWrangler(port, { cwd: folder, config: "wrangler.json", args: ["--persist-to", "state"] });
  }, 150_000);

  afterAll(() => stop(wrangler?.child, folder), 60_000);

  interface Asked {
    app?: string;
    back?: string;
    /** `undefined`: the app names none. */
    resource?: string;
    browser?: Browser;
  }

  /** The app sends the browser to page 1. */
  function begin({ app = APP, back = BACK, resource, browser = new Browser() }: Asked) {
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({ response_type: "code", client_id: app, redirect_uri: back, state: "app-state", code_challenge: s256(verifier), code_challenge_method: "S256", ...(resource && { resource }) });
    return { app, back, browser, verifier, response: browser.go(`${origin}/authorize?${query}`) };
  }

  /** Page 1, read and agreed to: the browser is on its way to GitHub. */
  async function toGitHub(asked: Asked) {
    const { response, ...rest } = begin(asked);
    const answer = await response;
    const page = await answer.text();
    expect(answer.status).toBe(200);
    const handle = decoded(/name="handle" value="([^"]+)"/.exec(page)![1]!);
    const sent = await rest.browser.post(`${origin}/authorize`, { handle, decision: "approve" });
    expect(sent.status).toBe(302);
    return { ...rest, page, answer, handle, github: new URL(sent.headers.get("location")!) };
  }

  /** What GitHub sends the browser back with, when `account` signed in there. */
  const fromGitHub = (github: URL, account: number) =>
    `${github.searchParams.get("redirect_uri")}?${new URLSearchParams({ code: `${account}.${github.searchParams.get("code_challenge")}`, state: github.searchParams.get("state")! })}`;

  /** Page 2: signed in as `account`, which agent? */
  async function toAgents({ account, ...asked }: Asked & { account: number }) {
    const { answer: _, page: __, ...rest } = await toGitHub(asked);
    const answer = await rest.browser.go(fromGitHub(rest.github, account));
    const page = await answer.text();
    const action = /action="(\/agent[^"]+)"/.exec(page)?.[1];
    return { ...rest, answer, page, action: action && origin + decoded(action) };
  }

  const token = (form: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`${origin}/oauth/token`, { method: "POST", headers, body: new URLSearchParams(form) });
  const refresh = (signedIn: { app: string; refresh_token: string }, headers?: Record<string, string>, more: Record<string, string> = {}) =>
    token({ grant_type: "refresh_token", client_id: signedIn.app, refresh_token: signedIn.refresh_token, ...more }, headers);

  /** The whole sign-in. */
  async function signIn({ agent, ...asked }: Asked & { account: number; agent: string }) {
    const { action, browser, app, back, verifier } = await toAgents(asked);
    const chosen = await browser.post(action!, { agent, decision: "approve" });
    expect(chosen.status).toBe(302);
    const landed = new URL(chosen.headers.get("location")!);
    expect(landed.searchParams.get("state")).toBe("app-state");
    expect(landed.searchParams.get("iss")).toBe(origin);
    const answer = await token({ grant_type: "authorization_code", client_id: app, code: landed.searchParams.get("code")!, redirect_uri: back, code_verifier: verifier });
    expect(answer.status).toBe(200);
    const { access_token, refresh_token, expires_in } = (await answer.json()) as { access_token: string; refresh_token: string; expires_in: number };
    return { app, access_token, refresh_token, expires_in };
  }

  /** What a board answers to a call with the token: the status, and the agent it is on the board. */
  const whoami = (access: string | undefined, id = TEAM) => call(origin, id, access === undefined ? {} : { authorization: `Bearer ${access}` });

  test("the server's metadata offers what apps look for", async () => {
    const metadata = (await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    });
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    // It knows both addresses of each board.
    expect((metadata.protected_resources as string[]).sort()).toEqual([board(TEAM), tools(TEAM), board(OTHER), tools(OTHER)].sort());
  });

  test("a board nobody signed in to answers 401, which leads to this server", async () => {
    const response = await fetch(tools(OTHER), { method: "POST" });
    expect(response.status).toBe(401);
    const url = `${origin}/.well-known/oauth-protected-resource/boards/${OTHER}/mcp`;
    expect(response.headers.get("www-authenticate")).toContain(url);
    expect(await (await fetch(url)).json()).toMatchObject({ resource: tools(OTHER), authorization_servers: [origin] });
  });

  for (const [how, metadataUrl, agent] of [["its document", APP, "alice"], ["registration", undefined, "alice-review"]] as const) {
    test(`the official MCP client signs in from the 401 on, by ${how}`, async () => {
      const saved: { client?: any; tokens?: any; verifier?: string; asked?: URL } = {};
      const back = "http://127.0.0.1:9999/callback";
      const provider: OAuthClientProvider = {
        redirectUrl: back,
        ...(metadataUrl && { clientMetadataUrl: metadataUrl }),
        clientMetadata: { client_name: "Registered", redirect_uris: [back], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
        clientInformation: () => saved.client,
        saveClientInformation: (client) => void (saved.client = client),
        tokens: () => saved.tokens,
        saveTokens: (tokens) => void (saved.tokens = tokens),
        redirectToAuthorization: (url) => void (saved.asked = url),
        saveCodeVerifier: (verifier) => void (saved.verifier = verifier),
        codeVerifier: () => saved.verifier!,
      };
      const transport = () => new StreamableHTTPClientTransport(new URL(tools(TEAM)), { authProvider: provider });
      const first = transport();
      await expect(new Client({ name: "test", version: "1" }).connect(first)).rejects.toThrow("Unauthorized");
      expect(saved.asked!.searchParams.get("resource")).toBe(tools(TEAM));

      const browser = new Browser();
      const consent = await (await browser.go(saved.asked!.href)).text();
      expect(consent).toContain(metadataUrl ? "published by <strong>client.test</strong>" : "Nobody checked it.");
      const approved = await browser.post(`${origin}/authorize`, { handle: decoded(/name="handle" value="([^"]+)"/.exec(consent)![1]!), decision: "approve" });
      const choice = await (await browser.go(fromGitHub(new URL(approved.headers.get("location")!), 1001))).text();
      const landed = await browser.post(origin + decoded(/action="(\/agent[^"]+)"/.exec(choice)![1]!), { agent, decision: "approve" });
      await first.finishAuth(new URL(landed.headers.get("location")!).searchParams.get("code")!);

      const client = new Client({ name: "test", version: "1" });
      await client.connect(transport());
      expect(client.getServerVersion()?.name).toBe("team");
      expect((await client.callTool({ name: "whoami", arguments: { board: TEAM } })).structuredContent).toMatchObject({ agent, board: TEAM });
      await client.close();
      // The client renews its token, and names the address again. The new one is good there, and there only.
      const renewed = await refresh({ app: saved.client.client_id, refresh_token: saved.tokens.refresh_token }, {}, { resource: tools(TEAM) });
      expect(renewed.status).toBe(200);
      const { access_token, resource } = (await renewed.json()) as { access_token: string; resource: string };
      expect(resource).toBe(tools(TEAM));
      expect(await whoami(access_token)).toEqual([200, agent]);
      expect(await whoami(access_token, OTHER)).toEqual([401]);
      expect((await fetch(`${board(TEAM)}/a2a`, { method: "POST", headers: { authorization: `Bearer ${access_token}` } })).status).toBe(401);
    });
  }

  test("page 1 says who asks, for what and where the access goes, and cannot be framed or scripted", async () => {
    const { page, answer, github } = await toGitHub({ resource: tools(TEAM) });
    expect(page).toContain("Test &#60;b&#62;Client&#60;/b&#62;");
    expect(page).not.toContain("<b>");
    expect(page).toContain("the board <strong>team</strong>");
    expect(page).toContain("Access goes to <strong>client.test</strong>");
    expect(page).not.toContain("a program on this computer");
    expect(answer.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    expect(Object.fromEntries(answer.headers)).toMatchObject({
      "x-frame-options": "DENY",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    // GitHub is asked for no permissions.
    expect(github.origin + github.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(Object.fromEntries(github.searchParams)).toEqual({
      client_id: "test-client",
      redirect_uri: `${origin}/github/callback`,
      state: expect.any(String),
      code_challenge: expect.any(String),
      code_challenge_method: "S256",
      prompt: "select_account",
      allow_signup: "false",
    });
    const local = await toGitHub({ resource: tools(TEAM), back: "http://127.0.0.1:5555/callback" });
    expect(local.page).toContain("a program on this computer");
  });

  test("a token for the tools is good at the tools of its board only, one for the board at all its endpoints", async () => {
    const narrow = await signIn({ account: 1001, agent: "alice", resource: tools(TEAM) });
    const wide = await signIn({ account: 1001, agent: "alice", resource: board(TEAM) });
    expect(narrow.expires_in).toBe(60 * 60);
    expect(await whoami(narrow.access_token)).toEqual([200, "alice"]);
    expect(await whoami(wide.access_token)).toEqual([200, "alice"]);
    const a2a = (access: string, id = TEAM) =>
      fetch(`${board(id)}/a2a`, {
        method: "POST",
        headers: { "content-type": "application/json", "a2a-version": "1.0", authorization: `Bearer ${access}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} }),
      });
    expect((await a2a(narrow.access_token)).status).toBe(401);
    expect((await a2a(wide.access_token)).status).toBe(200);
    const wake = (access: string) => partyline(`${board(TEAM).replace("http", "ws")}/partyline/wake/alice?v=1&token=${encodeURIComponent(access)}`);
    expect(await wake(narrow.access_token).closedWith()).toMatchObject({ code: 4401 });
    const stream = wake(wide.access_token);
    await stream.until(() => stream.frames.length > 0, "the first frame");
    stream.close();
    // Neither says anything at another board.
    await signIn({ account: 1002, agent: "bob", resource: tools(OTHER) });
    for (const { access_token } of [narrow, wide]) {
      expect(await whoami(access_token, OTHER)).toEqual([401]);
      expect((await a2a(access_token, OTHER)).status).toBe(401);
    }
    // A made-up one is refused, also when the store would not take its parts as a key.
    for (const madeUp of ["nope", "made:up:token", `1001:${"a".repeat(600)}:b`]) expect(await whoami(madeUp)).toEqual([401]);
  });

  test("one person is two agents in two sign-ins of one app", async () => {
    const both = [];
    for (const agent of ["alice", "alice-review"]) both.push(await signIn({ account: 1001, agent, resource: tools(TEAM) }));
    expect(await Promise.all(both.map((one) => whoami(one.access_token)))).toEqual([[200, "alice"], [200, "alice-review"]]);
  });

  test("an app must say which of two boards it means, and may mean no other address", async () => {
    for (const resource of [undefined, "https://else.example/mcp", `${origin}/boards/${TEAM}/a2a`]) {
      const answer = await begin({ resource }).response;
      // Anybody can register an app, so nothing leads on to it by itself: the person sees where it is first.
      expect([answer.status, answer.headers.has("location")]).toEqual([400, false]);
      const page = await answer.text();
      expect(page).toContain("at <strong>client.test</strong>");
      const back = new URL(decoded(/<a href="([^"]+)">/.exec(page)![1]!));
      expect(back.origin + back.pathname).toBe(BACK);
      expect(Object.fromEntries(back.searchParams)).toMatchObject({ error: "invalid_target", state: "app-state", iss: origin });
    }
  });

  test("an account that is not listed gets its number, and nothing else", async () => {
    const { answer, page, action } = await toAgents({ account: 9999, resource: tools(TEAM) });
    expect(answer.status).toBe(403);
    expect(answer.headers.has("location")).toBe(false);
    expect(page).toContain("GitHub account number <strong>9999</strong>");
    expect(action).toBeUndefined();
  });

  test("page 2 offers a person's own agents, and takes no other", async () => {
    const { page, action, browser } = await toAgents({ account: 1002, resource: tools(TEAM) });
    expect([...page.matchAll(/type="radio" name="agent" value="([^"]+)"/g)].map((m) => m[1])).toEqual(["bob"]);
    const chosen = await browser.post(action!, { agent: "alice", decision: "approve" });
    expect(chosen.status).toBe(403);
    expect(chosen.headers.has("location")).toBe(false);
  });

  test("each step works once, in its own browser and in its turn", async () => {
    const invalid = async (answer: Promise<Response>) => {
      const { status, headers } = await answer;
      expect(status).toBe(400);
      expect(headers.has("location")).toBe(false);
    };
    const one = await toAgents({ account: 1001, resource: tools(TEAM) });
    // Page 1 was used already, and a stranger has no cookie for either page.
    await invalid(one.browser.post(`${origin}/authorize`, { handle: one.handle, decision: "approve" }));
    await invalid(new Browser().post(`${origin}/authorize`, { handle: one.handle, decision: "approve" }));
    await invalid(new Browser().post(one.action!, { agent: "alice", decision: "approve" }));
    // GitHub's answer counts once too.
    await invalid(one.browser.go(fromGitHub(one.github, 1001)));
    expect((await one.browser.post(one.action!, { agent: "alice", decision: "approve" })).status).toBe(302);
    await invalid(one.browser.post(one.action!, { agent: "alice", decision: "approve" }));
    // Past GitHub without signing in there.
    const two = await toGitHub({ resource: tools(TEAM) });
    await invalid(two.browser.post(`${origin}/agent?state=${two.github.searchParams.get("state")}`, { agent: "alice", decision: "approve" }));
    // Neither page takes a body that is no form.
    await invalid(new Browser().go(`${origin}/authorize`, { method: "POST", body: "{}" }));
  });

  test("a person can say no on each page, and at GitHub", async () => {
    const refused = (answer: Response) => {
      expect(answer.status).toBe(302);
      const landed = new URL(answer.headers.get("location")!);
      expect(landed.origin + landed.pathname).toBe(BACK);
      expect(Object.fromEntries(landed.searchParams)).toMatchObject({ error: "access_denied", state: "app-state", iss: origin });
    };
    const { browser, response } = begin({ resource: tools(TEAM) });
    const handle = decoded(/name="handle" value="([^"]+)"/.exec(await (await response).text())![1]!);
    refused(await browser.post(`${origin}/authorize`, { handle, decision: "deny" }));
    const atGitHub = await toGitHub({ resource: tools(TEAM) });
    refused(await atGitHub.browser.go(`${origin}/github/callback?${new URLSearchParams({ error: "access_denied", state: atGitHub.github.searchParams.get("state")! })}`));
    const page2 = await toAgents({ account: 1001, resource: tools(TEAM) });
    refused(await page2.browser.post(page2.action!, { decision: "deny" }));
  });

  test("a code that GitHub refuses ends the sign-in, and the log says why without the secret", async () => {
    const { browser, github } = await toGitHub({ resource: tools(TEAM) });
    const answer = await browser.go(`${origin}/github/callback?${new URLSearchParams({ code: "1001.wrong", state: github.searchParams.get("state")! })}`);
    expect(answer.status).toBe(502);
    await logged("GitHub gave no token: 200 bad_verification_code");
    const log = wrangler.log().slice(wrangler.log().indexOf("Ready on"));
    expect(log).not.toContain("test-only-github-secret");
    expect(log).not.toContain(github.searchParams.get("state")!);
  });

  /** Wait until wrangler has printed `text`. */
  async function logged(text: string): Promise<void> {
    const end = Date.now() + 30_000;
    while (!wrangler.log().includes(text)) {
      if (Date.now() > end) throw new Error(`the log never said ${JSON.stringify(text)}:\n${wrangler.log()}`);
      await Bun.sleep(25);
    }
  }

  test("an app whose document cannot be read is refused, and the log names it", async () => {
    const answer = await begin({ app: "https://refuses.test/client.json", resource: tools(TEAM) }).response;
    expect(answer.status).toBe(400);
    expect(await answer.text()).toContain("own description could not be read");
    await logged("client metadata https://refuses.test/client.json");
    expect(wrangler.log()).toMatch(/client metadata https:\/\/refuses\.test\/client\.json .*403/);
  });

  test("a made-up request for a token changes nothing in the store", async () => {
    const changes = async (answer: Promise<Response>) => (await answer).headers.get("x-test-store-changes");
    const watch = { "x-test-store-changes": "1" };
    // What the header says when something changes.
    expect(await changes(fetch(`${origin}/authorize?${new URLSearchParams({ response_type: "code", client_id: APP, redirect_uri: BACK, resource: tools(TEAM), code_challenge: s256("any"), code_challenge_method: "S256" })}`, { headers: watch }))).toBe("put transaction");
    // An address nobody used before, an app whose document has moved, and an app that never registered.
    for (const client_id of ["https://client.test/made-up.json", "https://moved.test/client.json", "made-up"]) {
      expect(await changes(token({ client_id, grant_type: "refresh_token", refresh_token: "1001:made:up" }, watch))).toBe("");
      expect(await changes(token({ client_id, grant_type: "authorization_code", code: "1001:made:up", redirect_uri: BACK, code_verifier: "any" }, watch))).toBe("");
    }
    // Parts too long for a key are a refusal, not a failure of the store.
    expect((await token({ client_id: APP, grant_type: "refresh_token", refresh_token: `1001:${"a".repeat(600)}:b` })).status).toBe(400);
    expect((await token({ client_id: "a".repeat(600), grant_type: "refresh_token", refresh_token: "1001:made:up" })).status).toBe(401);
  });

  test("a registration is small, and outlasts a sign-in", async () => {
    const browser = new Browser();
    const register = (client_name: string) =>
      fetch(`${origin}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": browser.address },
        body: JSON.stringify({ client_name, redirect_uris: [BACK] }),
      });
    const long = await register("a".repeat(8 * 1024));
    expect([long.status, ((await long.json()) as { error: string }).error]).toEqual([400, "invalid_client_metadata"]);
    const { client_id_issued_at, client_secret_expires_at } = (await (await register("Short")).json()) as { client_id_issued_at: number; client_secret_expires_at: number };
    expect(client_secret_expires_at - client_id_issued_at).toBe(60 * 24 * 60 * 60);
  });

  test("one address can begin only so many sign-ins in a minute, and an IPv6 network counts as one", async () => {
    const register = (address: string) =>
      fetch(`${origin}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": address },
        body: JSON.stringify({ client_name: "Many", redirect_uris: [BACK], token_endpoint_auth_method: "none" }),
      });
    // The limit counts by the minute of the clock: one that began in between gives a second go.
    const fill = async (address: (i: number) => string) => {
      const statuses: number[] = [];
      for (let i = 0; i < 41 && !statuses.includes(429); i++) statuses.push((await register(address(i))).status);
      expect(statuses.at(-1)).toBe(429);
      return statuses.length;
    };
    expect(await fill((i) => `2001:db8:1:2::${i.toString(16)}`)).toBeGreaterThan(20);
    expect(await fill(() => "198.51.100.1")).toBeGreaterThan(20);
    const again = () => fetch(`${origin}/authorize`, { headers: { "cf-connecting-ip": "198.51.100.1" } });
    let same = await again();
    if (same.status !== 429) {
      await fill(() => "198.51.100.1");
      same = await again();
    }
    expect([same.status, same.headers.get("retry-after")]).toEqual([429, "60"]);
    const browser = new Browser();
    expect((await browser.go(`${origin}/authorize`)).status).toBe(400);
    // Somebody else, and somebody signed in already, notice nothing.
    expect((await register("198.51.100.2")).status).toBe(201);
    expect((await register("2001:db8:1:3::1")).status).toBe(201);
    expect((await fetch(`${origin}/.well-known/oauth-authorization-server`, { headers: { "cf-connecting-ip": "198.51.100.1" } })).status).toBe(200);
  });

  test("while the store takes no writes an app is told to try again, and keeps its sign-in", async () => {
    const signedIn = await signIn({ account: 1001, agent: "alice", resource: tools(TEAM) });
    // The writes may also run out in the middle of the answer.
    for (const from of ["", "token:", "grant:"]) {
      const answer = await refresh(signedIn, { "x-test-store-full": from });
      expect([answer.status, answer.headers.get("retry-after"), await answer.json()]).toEqual([503, "60", { error: "temporarily_unavailable" }]);
      // Nor does it leave a token that nobody was told of.
      expect(answer.headers.get("x-test-tokens-left")).toBe("0");
    }
    expect(await whoami(signedIn.access_token)).toEqual([200, "alice"]);
    expect((await refresh(signedIn)).status).toBe(200);
  });

  test("a code still works after the store failed, once", async () => {
    const { action, browser, app, back, verifier } = await toAgents({ account: 1001, resource: tools(TEAM) });
    const chosen = await browser.post(action!, { agent: "alice", decision: "approve" });
    const code = new URL(chosen.headers.get("location")!).searchParams.get("code")!;
    const use = (headers?: Record<string, string>) => token({ grant_type: "authorization_code", client_id: app, code, redirect_uri: back, code_verifier: verifier }, headers);
    for (const from of ["", "token:", "grant:"]) expect((await use({ "x-test-store-full": from })).status).toBe(503);
    const answer = await use();
    expect(answer.status).toBe(200);
    const { access_token } = (await answer.json()) as { access_token: string };
    expect(await whoami(access_token)).toEqual([200, "alice"]);
    // Used twice, it ends the sign-in.
    const second = await use();
    expect([second.status, ((await second.json()) as { error: string }).error]).toEqual([400, "invalid_grant"]);
    expect(await whoami(access_token)).toEqual([401]);
  });

  /** Send requests for a token that all have read the grant and wait before they write, do `meanwhile`, and let them go on. */
  async function together(name: string, requests: ((headers: Record<string, string>) => Promise<Response>)[], meanwhile?: () => Promise<void>): Promise<Response[]> {
    const answers = Promise.all(requests.map((request) => request({ "x-test-wait": name })));
    const at = `${origin}/x-test-waiting/${name}`;
    for (const end = Date.now() + 30_000; (await (await fetch(at)).json()) !== requests.length; await Bun.sleep(10)) {
      if (Date.now() > end) throw new Error("the requests never came to their first write");
    }
    await meanwhile?.();
    await fetch(at, { method: "POST" });
    return answers;
  }
  const inOrder = (answers: Response[]) => answers.sort((a, b) => a.status - b.status);

  test("of two requests at once with one code or one refresh token, one gets a token", async () => {
    const { action, browser, app, back, verifier } = await toAgents({ account: 1001, resource: tools(TEAM) });
    const chosen = await browser.post(action!, { agent: "alice", decision: "approve" });
    const code = new URL(chosen.headers.get("location")!).searchParams.get("code")!;
    const use = (headers: Record<string, string>) => token({ grant_type: "authorization_code", client_id: app, code, redirect_uri: back, code_verifier: verifier }, headers);
    type Tokens = { access_token: string; refresh_token: string };
    // The other one must not try again: a code that was used ends the sign-in.
    const [won, lost] = inOrder(await together("code", [use, use]));
    expect([won!.status, lost!.status, lost!.headers.has("retry-after"), await lost!.json()]).toEqual([200, 400, false, { error: "invalid_grant" }]);
    const signedIn = { app, ...((await won!.json()) as Tokens) };
    // An app that renews may, and gets a token then.
    const renew = (headers: Record<string, string>) => refresh(signedIn, headers);
    const [first, second] = inOrder(await together("refresh", [renew, renew]));
    expect([first!.status, second!.status, second!.headers.get("retry-after")]).toEqual([200, 503, "60"]);
    expect(await whoami(((await first!.json()) as Tokens).access_token)).toEqual([200, "alice"]);
    const again = await refresh(signedIn);
    expect(again.status).toBe(200);
    expect(await whoami(((await again.json()) as Tokens).access_token)).toEqual([200, "alice"]);
  });

  test("a sign-in that ends while its token is renewed stays ended", async () => {
    const signedIn = await signIn({ account: 1001, agent: "alice", resource: tools(TEAM) });
    const [answer] = await together("ended", [(headers) => refresh(signedIn, headers)], async () => {
      expect((await token({ client_id: signedIn.app, token: signedIn.refresh_token, token_type_hint: "refresh_token" })).status).toBe(200);
      // KV takes the next write of this grant at its first try.
      await Bun.sleep(1_000);
    });
    expect([answer!.status, await answer!.json()]).toEqual([400, { error: "invalid_grant" }]);
    expect((await refresh(signedIn)).status).toBe(400);
  });

  test("a board that is not on the list says nothing", async () => {
    const unlisted = "01JF3Q2Z8X5V7W9Y0A1B2C3D4G";
    const listed = [`/boards/${TEAM}/.well-known/agent-card.json`, `/.well-known/oauth-protected-resource/boards/${TEAM}/mcp`, `/.well-known/oauth-protected-resource/boards/${TEAM}`];
    for (const path of listed) {
      expect((await fetch(origin + path)).status).toBe(200);
      expect((await fetch(origin + path.replace(TEAM, unlisted))).status).toBe(404);
    }
    for (const path of ["/mcp", "/a2a", "/home", ""]) expect((await fetch(board(unlisted) + path, { method: path.length === 4 ? "POST" : "GET" })).status).toBe(404);
  });

  test("another hostname of this Worker serves nothing", async () => {
    const elsewhere = origin.replace("127.0.0.1", "localhost");
    for (const path of ["/.well-known/oauth-authorization-server", `/boards/${TEAM}/home`, "/authorize"]) {
      expect((await fetch(elsewhere + path)).status).toBe(404);
    }
  });

  // From here on the list changes. Each change is a deploy, and the last tests need what the ones before left.
  test("a person or an agent off the list is out at once, and signed_in_after ends older sign-ins", async () => {
    const alice = await signIn({ account: 1001, agent: "alice", resource: tools(TEAM) });
    const idle = await signIn({ account: 1001, agent: "alice", resource: tools(TEAM) });
    const review = await signIn({ account: 1001, agent: "alice-review", resource: tools(TEAM) });
    const bob = await signIn({ account: 1002, agent: "bob", resource: tools(TEAM) });
    const is = (access: string, status: number) => async () => (await whoami(access))[0] === status;

    // Bob leaves, and Alice keeps one of her two agents.
    await redeploy({ PEOPLE: [{ github_id: 1001, agents: ["alice-review"] }] }, is(bob.access_token, 401));
    expect(await whoami(alice.access_token)).toEqual([401]);
    expect(await whoami(review.access_token)).toEqual([200, "alice-review"]);
    for (const out of [alice, bob]) {
      const answer = await refresh(out);
      expect([answer.status, ((await answer.json()) as { error: string }).error]).toEqual([400, "invalid_grant"]);
    }

    // Back on the list: the sign-in that was refused a refresh has ended. One that never asked works again,
    await redeploy({}, is(idle.access_token, 200));
    expect(await whoami(alice.access_token)).toEqual([401]);
    // unless the list says that older sign-ins no longer count.
    // That holds for a browser too that was past GitHub and has yet to choose.
    const open = await toAgents({ account: 1001, resource: tools(TEAM) });
    await redeploy({ PEOPLE: [{ ...PEOPLE[0], signed_in_after: Date.now() }] }, is(idle.access_token, 401));
    expect((await refresh(idle)).status).toBe(400);
    const late = await open.browser.post(open.action!, { agent: "alice", decision: "approve" });
    expect([late.status, late.headers.has("location")]).toEqual([403, false]);
    const fresh = await signIn({ account: 1001, agent: "alice", resource: tools(TEAM) });
    expect(await whoami(fresh.access_token)).toEqual([200, "alice"]);

    // An empty list admits nobody.
    await redeploy({ PEOPLE: [] }, is(fresh.access_token, 401));
    expect((await toAgents({ account: 1001, resource: tools(TEAM) })).answer.status).toBe(403);
  });

  test("with one board, an app that names none gets a token for its tools", async () => {
    const metadata = async () => (await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()) as { protected_resources: string[] };
    // Three people are in the middle of a sign-in to the board that leaves the list.
    const asked = { account: 1002, resource: tools(OTHER) };
    await redeploy({}, async () => (await toAgents(asked)).answer.status === 200);
    const atPage1 = begin(asked);
    const handle = decoded(/name="handle" value="([^"]+)"/.exec(await (await atPage1.response).text())![1]!);
    const atGitHub = await toGitHub(asked);
    const atPage2 = await toAgents(asked);
    const open = async () => (await Promise.all(["/home", "/.well-known/agent-card.json"].map((path) => fetch(board(OTHER) + path)))).map((answer) => answer.status);
    // A board signs no home record for an `http:` address, as it has here.
    expect(await open()).toEqual([500, 200]);
    await redeploy({ BOARDS: { team: TEAM } }, async () => (await metadata()).protected_resources.length === 2);
    // The board is still there, but it says nothing more, not even what a board tells everyone.
    expect(await open()).toEqual([404, 404]);
    for (const answer of [
      await atPage1.browser.post(`${origin}/authorize`, { handle, decision: "approve" }),
      await atGitHub.browser.go(fromGitHub(atGitHub.github, 1002)),
      await atPage2.browser.post(atPage2.action!, { agent: "bob", decision: "approve" }),
    ]) {
      expect([answer.status, answer.headers.has("location")]).toEqual([400, false]);
      expect(await answer.text()).toContain("This sign-in is not valid");
    }
    const signedIn = await signIn({ account: 1002, agent: "bob" });
    expect(await whoami(signedIn.access_token)).toEqual([200, "bob"]);
    // As the app that has learned to name one asks later.
    expect((await refresh(signedIn, {}, { resource: tools(TEAM) })).status).toBe(200);
  });
});
