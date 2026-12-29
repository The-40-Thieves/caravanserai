// The example with a stand-in for the outside world: every request it sends
// is answered here, so the tests need no network and no GitHub account.

import example, { Board, type Env } from "../src/index";

const SECRET = "test-only-github-secret";
const base64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function outside(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.href === "https://github.com/login/oauth/access_token") {
    // A code is `{account number}.{the PKCE challenge it was asked with}`.
    const form = new URLSearchParams(await request.text());
    const [account, challenge] = String(form.get("code")).split(".");
    const digest = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(form.get("code_verifier")))));
    if (form.get("client_secret") !== SECRET || digest !== challenge) return Response.json({ error: "bad_verification_code" });
    return Response.json({ access_token: `gh.${account}`, scope: "", token_type: "bearer" });
  }
  if (url.href === "https://api.github.com/user") {
    const account = Number(request.headers.get("authorization")?.split(".")[1]);
    // GitHub refuses a request without a user agent.
    return request.headers.has("user-agent") ? Response.json({ id: account, login: "somebody" }) : new Response(null, { status: 403 });
  }
  if (url.hostname === "client.test") {
    return Response.json({
      client_id: url.href,
      client_name: "Test <b>Client</b>",
      redirect_uris: ["https://client.test/callback", "http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }
  // An app whose document has moved.
  if (url.hostname === "moved.test") return Response.redirect("https://client.test/client.json", 302);
  // An app whose server lets no Worker in.
  if (url.hostname === "refuses.test") return new Response("no", { status: 403 });
  throw new Error(`the example asked for ${url.origin}, which these tests do not know`);
}
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => outside(new Request(input, init))) as typeof fetch;

/** The store, with `write` in place of its own `put` and `delete`. */
const store = (kv: KVNamespace, write: (method: "put" | "delete", key: string, go: () => Promise<void>) => Promise<void>) =>
  new Proxy(kv, {
    get(target, name) {
      const member = Reflect.get(target, name) as unknown;
      if (typeof member !== "function") return member;
      if (name === "put" || name === "delete") return (key: string, ...rest: unknown[]) => write(name, key, () => member.call(target, key, ...rest));
      return member.bind(target);
    },
  });

/** When each key was written last. */
const written = new Map<string, number>();

export { Board };
export default {
  async fetch(request, env, ctx) {
    // The account's writes for the day are used up: all of them, or from the kind of key on that the header names.
    const from = request.headers.get("x-test-store-full");
    if (from !== null) {
      const full = store(env.OAUTH_KV, (method, key, go) => (method === "put" && key.startsWith(from) ? Promise.reject(new Error("KV put() limit exceeded for the day.")) : go()));
      return example.fetch(request, { ...env, OAUTH_KV: full }, ctx);
    }
    // Say what the request changed in the store.
    if (request.headers.has("x-test-store-changes")) {
      const changes: string[] = [];
      const watched = store(env.OAUTH_KV, (method, key, go) => (changes.push(`${method} ${key.split(":")[0]}`), go()));
      const answer = new Response((await example.fetch(request, { ...env, OAUTH_KV: watched }, ctx)).body);
      answer.headers.set("x-test-store-changes", changes.join());
      return answer;
    }
    // KV takes one write per second for each key. The local one does not mind.
    const slow = request.headers.has("x-test-slow-token");
    const busy = store(env.OAUTH_KV, async (method, key, go) => {
      // Time for something else to happen between the reading of a grant and its writing.
      if (slow && method === "put" && key.startsWith("token:")) await new Promise((resolve) => setTimeout(resolve, 600));
      if (method === "put") {
        if (Date.now() - (written.get(key) ?? 0) < 1000) throw new Error("KV PUT failed: 429 Too Many Requests");
        written.set(key, Date.now());
      }
      return go();
    });
    return example.fetch(request, { ...env, OAUTH_KV: busy }, ctx);
  },
} satisfies ExportedHandler<Env>;
