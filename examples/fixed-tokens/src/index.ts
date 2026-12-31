// A throwaway board Worker whose agents have fixed tokens. The conformance
// command needs one to test a hosted board. For people who sign in, see
// ../sign-in.

import { env as settings } from "cloudflare:workers";
import { loadTokens, parseConfig, resourceValidator, standalonePolicy, type StaticToken, staticTokens } from "@caravanserai/standalone";
import { type BoardRpc, boardObject, boardWorker, createBoard } from "@caravanserai/worker";
import wasm from "../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm";

export interface Env {
  BOARDS: DurableObjectNamespace<BoardRpc & Rpc.DurableObjectBranded>;
  ORIGIN: string;
  BOARD_ID: string;
  EDGES: unknown;
  /** The text of tokens.json: hashes, never a token. */
  TOKENS?: string;
}

const { ORIGIN, BOARD_ID, EDGES } = settings as unknown as Env;
// Every request is compared with it as it is, so a slash at its end would make each answer a 404.
if (URL.parse(ORIGIN)?.origin !== ORIGIN) throw new TypeError(`ORIGIN must be like https://boards.example.com, in lower case, with no path and no slash at the end, not ${ORIGIN}`);
const POLICY = parseConfig({ edges: EDGES });

/** The list as `caravanserai agent add` writes it. Without a good one nobody gets in: each request with a token gets 503. */
function tokensOf(text = ""): StaticToken[] {
  const tokens = loadTokens(text);
  if (tokens.some(({ expires_at }) => expires_at === undefined)) throw new TypeError("TOKENS: every token must have an end");
  return tokens;
}

export const Board = boardObject<Env>({ wasm, policy: () => standalonePolicy(POLICY, { hosted: true }) });

const boards = boardWorker<Env>({
  boards: (env) => env.BOARDS,
  origin: ORIGIN,
  // There must be one. Nobody signs in here.
  authorizationServers: () => [ORIGIN],
  validateToken: (env) => resourceValidator(staticTokens(() => tokensOf(env.TOKENS))),
});

/** Make the board, if it is not there. */
async function ensureBoard(env: Env): Promise<void> {
  const stub = env.BOARDS.getByName(BOARD_ID);
  if (await stub.hosted()) return;
  try {
    await createBoard(env.BOARDS, BOARD_ID);
  } catch (error) {
    if (!(await stub.hosted())) throw error; // another request made it meanwhile
  }
}

export default {
  async fetch(request, env, ctx) {
    const { origin, pathname } = new URL(request.url);
    // The first home record names ORIGIN for good. With a wrong ORIGIN this answers 404, and signs nothing.
    if (origin !== ORIGIN) return new Response("Not Found", { status: 404 });
    // One board only, the one in the settings: also one that earlier settings made is not served.
    if (pathname.split("/boards/", 2)[1]?.split("/", 1)[0] !== BOARD_ID) return new Response("Not Found", { status: 404 });
    // Anybody may open it: what it says is public.
    if (pathname === `/boards/${BOARD_ID}/home`) await ensureBoard(env);
    return boards.fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
