// A test deployment of the Durable Object host: a static token table in
// place of a real authorization server, and a fixture-only route that
// creates boards. Run by worker.test.ts under wrangler's local workerd.

import wasm from "../../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm";
import { boardObject, boardWorker, createBoard, type BoardRpc } from "../../src";

interface Env {
  BOARDS: DurableObjectNamespace<BoardRpc & Rpc.DurableObjectBranded>;
}

/** Token -> agent. A token for "not an agent" checks the agent_id grammar. */
const TOKENS: Record<string, string> = {
  "tok-alice": "alice",
  "tok-bob": "bob",
  "tok-board": "@board",
};
const ACTIONS = ["card.create", "card.claim", "card.heartbeat", "card.transition", "card.link"];
const EDGES = new Set(
  [["alice", "bob", "message"], ...["alice", "bob"].flatMap((a) => ACTIONS.map((k) => [a, "@board", k]))].map((e) =>
    e.join("\u0000"),
  ),
);

export const Board = boardObject<Env>({
  wasm,
  policy: () => ({
    now: () => Date.now(),
    edge: (s, r, a) => EDGES.has([s, r, a].join("\u0000")),
    admit: () => undefined,
    approve: () => ({ approval: "allow" }),
  }),
});

const app = boardWorker<Env, Record<string, never>>({
  boards: (env) => env.BOARDS,
  authorizationServers: () => ["https://issuer.test"],
  validateToken: () => async (resource, token) => {
    // Issued for some other resource: the resource server must refuse it.
    if (token === "tok-elsewhere") {
      return { props: {}, audience: "https://elsewhere.test/boards/x", userId: "alice", clientId: "test-client", scope: [] };
    }
    const agent = TOKENS[token];
    if (agent === undefined) return null;
    return { props: {}, audience: resource, userId: agent, clientId: "test-client", scope: [] };
  },
});

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/test/boards") {
      return Response.json(await createBoard(env.BOARDS));
    }
    return app.fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
