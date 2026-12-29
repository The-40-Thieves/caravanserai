// Sign-in with a GitHub OAuth app that asks for no permissions. GitHub tells
// us one thing, the account's number, and its token is then dropped.

const AUTHORIZE = "https://github.com/login/oauth/authorize";
const TOKEN = "https://github.com/login/oauth/access_token";
const USER = "https://api.github.com/user";
const TIMEOUT_MS = 10_000;

export interface GitHubApp {
  id: string;
  secret: string;
  /** This Worker's callback, exactly as registered with GitHub. */
  callback: string;
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** A PKCE verifier: 32 random bytes. */
export const newVerifier = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** Where to send the browser. No `scope`: the token can read public data only. */
export async function authorizeUrl(app: GitHubApp, state: string, verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const url = new URL(AUTHORIZE);
  url.search = new URLSearchParams({
    client_id: app.id,
    redirect_uri: app.callback,
    state,
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    prompt: "select_account",
    allow_signup: "false",
  }).toString();
  return url.href;
}

/** The number of the account that signed in. Throws when GitHub does not say. */
export async function accountNumber(app: GitHubApp, code: string, verifier: string): Promise<number> {
  const exchanged = await fetch(TOKEN, {
    method: "POST",
    headers: { accept: "application/json" },
    body: new URLSearchParams({ client_id: app.id, client_secret: app.secret, code, redirect_uri: app.callback, code_verifier: verifier }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // GitHub answers a refused code with 200 and an `error` member.
  const { access_token: token, error } = (await exchanged.json()) as { access_token?: unknown; error?: unknown };
  if (!exchanged.ok || typeof token !== "string") throw new Error(`GitHub gave no token: ${exchanged.status} ${String(error)}`);
  const answer = await fetch(USER, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "caravanserai-sign-in" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!answer.ok) throw new Error(`GitHub did not name the account: ${answer.status}`);
  const { id } = (await answer.json()) as { id?: unknown };
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new Error("GitHub gave no account number");
  return id;
}
