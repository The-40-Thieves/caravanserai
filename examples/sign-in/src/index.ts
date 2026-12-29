// A board Worker that signs people in with GitHub and lets each of them
// choose which of their agents an app is. One Worker, two roles: the OAuth
// authorization server, and the boards behind it.

import { env as settings } from "cloudflare:workers";
import {
  AuthorizationError,
  authorizationErrorRedirect,
  type AuthRequest,
  CimdFetchError,
  OAuthAuthorizationServer,
  OAuthError,
} from "@cloudflare/workers-oauth-provider";
import { standalonePolicy } from "@caravanserai/standalone";
import { type BoardRpc, boardObject, boardWorker, createBoard } from "@caravanserai/worker";
import wasm from "../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm";
import { counts, parseBoards, parseEdges, parseOrigin, parsePeople, type SignIn } from "./config";
import { accountNumber, authorizeUrl, type GitHubApp, newVerifier } from "./github";
import { fits, networkOf } from "./limits";
import { agentPage, consentPage, notListedPage, problemPage, refusedPage } from "./pages";
import { SignInOver, storeOf, tokenStoreOf } from "./store";

export interface Env {
  BOARD: DurableObjectNamespace<BoardRpc & Rpc.DurableObjectBranded>;
  OAUTH_KV: KVNamespace;
  SIGN_IN_LIMIT: RateLimit;
  ORIGIN: unknown;
  BOARDS: unknown;
  PEOPLE: unknown;
  EDGES: unknown;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
}

/** How long an access token lasts, in seconds. At most 24 hours on a hosted board. */
const ACCESS_TOKEN_SECONDS = 60 * 60;
/** How long a sign-in lasts, in seconds, however often its token is renewed. Then the person signs in again. */
const SIGN_IN_SECONDS = 30 * 24 * 60 * 60;

const vars = settings as unknown as Env;
const ORIGIN = parseOrigin(vars.ORIGIN);
const PEOPLE = parsePeople(vars.PEOPLE);
const BOARDS = parseBoards(vars.BOARDS);
const EDGES = parseEdges(vars.EDGES);

/** The board's address. A token for it is good at every endpoint of the board. */
const addressOf = (board: string) => `${ORIGIN}/boards/${board}`;
/** The address of the board's tools, which an app asks for. A token for it is good there only. */
const toolsOf = (board: string) => `${addressOf(board)}/mcp`;
/** Every address a token may be for, and its board. */
const RESOURCES = new Map([...BOARDS.keys()].flatMap((board) => [[toolsOf(board), board] as const, [addressOf(board), board] as const]));

const auth = new OAuthAuthorizationServer<Env>({
  issuer: ORIGIN,
  resources: [...RESOURCES.keys()],
  // An old client names no resource. With one board there is no doubt which tools it means.
  ...(BOARDS.size === 1 && { defaultResource: toolsOf([...BOARDS.keys()][0]!) }),
  clientIdMetadataDocumentEnabled: true,
  // A copy would be a write for each address that a stranger names at /oauth/token, where no limit holds.
  // Without one, an app can neither sign in nor renew its token while the server of its document is down.
  clientIdMetadataDocumentFallback: false,
  clientRegistrationEndpoint: "/oauth/register", // for clients without a metadata document
  clientRegistrationCallback: ({ clientMetadata }) => {
    if (!fits(clientMetadata)) return { description: "The client metadata is too long" };
  },
  // The library starts it anew at a renewal once half has gone, so it outlasts every sign-in of the app.
  clientRegistrationTTL: 2 * SIGN_IN_SECONDS,
  accessTokenTTL: ACCESS_TOKEN_SECONDS,
  refreshTokenTTL: SIGN_IN_SECONDS,
  // Also asked at each refresh. invalid_grant ends the grant and every token of it.
  tokenExchangeCallback: ({ props }) => {
    if (!counts(PEOPLE, props as SignIn)) throw new OAuthError("invalid_grant", { description: "this sign-in no longer counts" });
  },
});

export const Board = boardObject<Env>({ wasm, policy: () => standalonePolicy(EDGES, { hosted: true }) });

const boards = boardWorker<Env, SignIn>({
  boards: (env) => env.BOARD,
  origin: ORIGIN,
  authorizationServers: () => [ORIGIN],
  name: (_env, board) => BOARDS.get(board),
  // The person chose the agent, but only from their own list, and this Worker wrote it down.
  identify: (_auth, signIn) => signIn.agent,
  validateToken: (env) => async (resource, token) => {
    if (!RESOURCES.has(resource)) return null;
    const found = await auth.getOAuthApi(env).unwrapToken<SignIn>(token);
    // Asked at every use, so a person or an agent taken off the list is out from their next call on.
    if (!found || typeof found.audience !== "string" || !counts(PEOPLE, found.grant.props)) return null;
    // The token's own audience, not the resource asked about: the board Worker compares the two.
    return { props: found.grant.props, audience: found.audience, expiresAt: found.expiresAt, userId: found.userId, clientId: found.grant.clientId, scope: found.scope };
  },
});

/** What waits while the person is at GitHub, and then while they choose. */
type Waiting = { step: "github"; verifier: string } | { step: "agent"; account: number; signed_in_at: number };

/** The board an app asked for. A deploy may have taken it off the list since this sign-in began. */
function boardOf(request: AuthRequest): string {
  const board = RESOURCES.get(String(request.resource));
  if (!board) throw new AuthorizationError("invalid_target", { description: "This board is not served here" });
  return board;
}
const boardNameOf = (request: AuthRequest) => BOARDS.get(boardOf(request))!;

/** What a page of ours sent. A body that is no form chooses nothing. */
const formOf = (request: Request) => request.formData().catch(() => new FormData());

function redirect(location: string, headers = new Headers()): Response {
  headers.set("location", location);
  headers.set("cache-control", "no-store");
  return new Response(null, { status: 302, headers });
}

/** Make the board the first time someone signs in to it. */
async function ensureBoard(env: Env, board: string): Promise<void> {
  const stub = env.BOARD.getByName(board);
  if (await stub.hosted()) return;
  try {
    await createBoard(env.BOARD, board);
  } catch (error) {
    if (!(await stub.hosted())) throw error; // somebody else made it meanwhile
  }
}

async function signIn(request: Request, env: Env): Promise<Response> {
  const oauth = auth.getOAuthApi(env);
  const app: GitHubApp = { id: env.GITHUB_CLIENT_ID, secret: env.GITHUB_CLIENT_SECRET, callback: `${ORIGIN}/github/callback` };
  const url = new URL(request.url);

  switch (`${request.method} ${url.pathname}`) {
    // 1. Who is asking, and for what. Before GitHub, so that nobody's app can use ours unseen.
    case "GET /authorize": {
      const asked = await oauth.parseAuthRequest(request);
      const client = await oauth.describeConsent(asked);
      const consent = await oauth.beginConsent(asked);
      return consentPage(client, boardNameOf(asked), consent.handle, consent.headers);
    }
    // 2. The person agreed: off to GitHub.
    case "POST /authorize": {
      const form = await formOf(request);
      const handle = String(form.get("handle"));
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return redirect(denied.redirectTo, denied.headers);
      }
      const approved = await oauth.approveConsent(request, handle);
      boardOf(approved.request);
      const verifier = newVerifier();
      const { state, headers } = await oauth.beginUpstream(approved.request, { data: { step: "github", verifier } satisfies Waiting, headers: approved.headers });
      return redirect(await authorizeUrl(app, state, verifier), headers);
    }
    // 3. Back from GitHub: is this account on the list, and which agents are theirs?
    case "GET /github/callback": {
      const { request: asked, data, headers } = await oauth.finishUpstream<Waiting>(request);
      if (data.step !== "github") return problemPage(400, "This page was opened out of turn.");
      const code = url.searchParams.get("code");
      if (!code) return redirect(authorizationErrorRedirect(asked, "access_denied"), headers);
      boardOf(asked);
      const account = await accountNumber(app, code, data.verifier);
      const person = PEOPLE.find((p) => p.github_id === account);
      if (!person) return notListedPage(account, headers);
      const next = await oauth.beginUpstream(asked, { data: { step: "agent", account, signed_in_at: Date.now() } satisfies Waiting, headers });
      return agentPage(await oauth.describeConsent(asked), boardNameOf(asked), person.agents, next.state, next.headers);
    }
    // 4. The person chose. The account comes from storage, the agent is checked against the list again.
    case "POST /agent": {
      // First, as the state is in the address: a stranger's body is never read.
      const { request: asked, data, headers } = await oauth.finishUpstream<Waiting>(request);
      if (data.step !== "agent") return problemPage(400, "This page was opened out of turn.");
      const form = await formOf(request);
      if (form.get("decision") !== "approve") return redirect(authorizationErrorRedirect(asked, "access_denied"), headers);
      const props: SignIn = { github_id: data.account, agent: String(form.get("agent")), signed_in_at: data.signed_in_at };
      if (!counts(PEOPLE, props)) return problemPage(403, "That agent is not yours, or this sign-in no longer counts.");
      await ensureBoard(env, boardOf(asked));
      const { redirectTo } = await oauth.completeAuthorization({ request: asked, userId: String(data.account), metadata: { agent: props.agent }, scope: [], props });
      return redirect(redirectTo, headers);
    }
    default:
      return new Response("Not Found", { status: 404 });
  }
}

const SIGN_IN = new Set(["/authorize", "/github/callback", "/agent"]);
/** Where a stranger makes this Worker write to its store. A made-up request for a token writes nothing. */
const LIMITED = new Set(["/authorize", "/oauth/register"]);
/** What a board answers, and what says where to sign in to it. */
const AT_A_BOARD = /^(?:\/\.well-known\/oauth-protected-resource)?\/boards\/([^/]*)/;

export default {
  async fetch(request, bindings, ctx) {
    const env = { ...bindings, OAUTH_KV: storeOf(bindings.OAUTH_KV) };
    const { origin, pathname } = new URL(request.url);
    // One address only: an older version at a preview address would still have the older list.
    if (origin !== ORIGIN) return new Response("Not Found", { status: 404 });
    const board = AT_A_BOARD.exec(pathname)?.[1];
    // A board off the list says nothing more, not even what a board tells everyone.
    if (board !== undefined) return BOARDS.has(board) ? boards.fetch!(request, env, ctx) : new Response("Not Found", { status: 404 });
    if (LIMITED.has(pathname)) {
      const { success } = await env.SIGN_IN_LIMIT.limit({ key: networkOf(request.headers.get("cf-connecting-ip") ?? "") });
      if (!success) return new Response("Too many sign-ins from your address. Wait a minute, then try again.", { status: 429, headers: { "retry-after": "60" } });
    }
    if (!SIGN_IN.has(pathname)) {
      try {
        if (pathname !== "/oauth/token") return await auth.fetch(request, env, ctx);
        const { store, finish } = tokenStoreOf(env.OAUTH_KV);
        const answer = await auth.fetch(request, { ...env, OAUTH_KV: store }, ctx);
        if (answer.ok) await finish();
        return answer;
      } catch (error) {
        // An app that tried again with a code that was used would end the sign-in made with it.
        if (error instanceof SignInOver) return Response.json({ error: "invalid_grant" }, { status: 400, headers: { "cache-control": "no-store" } });
        // The store failed, say. That is no refusal: the app keeps its sign-in and tries again.
        console.error("authorization server failed", error);
        return Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: { "retry-after": "60", "cache-control": "no-store" } });
      }
    }
    try {
      return await signIn(request, env);
    } catch (error) {
      // The app asked wrongly. Anybody can register one, so a link to this Worker must not lead on to it unasked.
      if (error instanceof AuthorizationError && error.redirectTo) return refusedPage(error.description, error.redirectTo);
      if (error instanceof AuthorizationError) return problemPage(400, "This sign-in is not valid, has expired, or was opened in another browser.");
      if (error instanceof CimdFetchError) {
        // Nobody else hears of it: the app's own server may be refusing this one.
        console.error("client metadata", error.metadataUrl, error.detail);
        return problemPage(400, "The app's own description could not be read.");
      }
      // Never the address of the request, which has the code and the state.
      console.error("sign-in failed", error);
      return problemPage(502, "The sign-in could not be finished.");
    }
  },
} satisfies ExportedHandler<Env>;
