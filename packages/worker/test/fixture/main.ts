// A test deployment of the Durable Object host: a static token table in
// place of a real authorization server, and a fixture-only route that
// creates boards, plus the conformance hooks (policy knobs and a store
// dump), and a second board class whose receipts a host signer signs. Run
// by worker.test.ts and conformance.test.ts under local workerd.

import { createPrivateKey, sign } from "node:crypto";
import wasm from "../../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm";
import { type Knobs, THROWING_TOKEN, TOKENS, testPolicy } from "@caravanserai/conformance/policy";
import { boardObject, boardWorker, createBoard, type BoardRpc } from "../../src";

interface Env {
  BOARDS: DurableObjectNamespace<BoardRpc & Rpc.DurableObjectBranded>;
  SIGNED: DurableObjectNamespace<BoardRpc & Rpc.DurableObjectBranded>;
}

/** A fixed, test-only board key, held by the "host" rather than the board object. */
const TEST_KEY = {
  kty: "OKP",
  crv: "Ed25519",
  x: "AOlcmcFTFRr5Dvz-x5EJLC46aqNloNVfdj4z_NMwsSY",
  d: "i4dJGxWx8qTEmVREgnn37UFa8_JidkZK9Db6MzvlfUQ",
};
const signingKey = createPrivateKey({ key: TEST_KEY, format: "jwk" });

/** Boards whose receipts the host signs (spec section 14, receipt signer). */
export const SignedBoard = boardObject<Env>({
  wasm,
  policy: () => testPolicy(() => undefined),
  signer: () => ({
    keyId: `ed25519:${TEST_KEY.x}`,
    sign: (message) => new Uint8Array(sign(null, message, signingKey)),
  }),
});

/**
 * Per-board policy knobs for the conformance suite. Set only through the
 * board object's own `knobs` method, so the map read by a board's policy is
 * the one in that object's isolate.
 */
const KNOBS = new Map<string, Knobs>();

const Base = boardObject<Env>({ wasm, policy: (board) => testPolicy(() => KNOBS.get(board)) });

/** The board object with test-only hooks: policy knobs and a store dump. */
export class Board extends Base {
  async knobs(board: string, k: Knobs): Promise<void> {
    KNOBS.set(board, k);
  }

  async dump(): Promise<{ receipts: string[]; envelopes: string[] }> {
    const sql = this.ctx.storage.sql;
    return {
      receipts: [...sql.exec<{ body: string }>("SELECT body FROM receipts ORDER BY seq")].map((r) => r.body),
      envelopes: [...sql.exec<{ envelope: string }>("SELECT envelope FROM messages ORDER BY seq")].map((r) => r.envelope),
    };
  }
}

const app = boardWorker<Env, { broken?: boolean }>({
  boards: (env) => env.BOARDS,
  authorizationServers: () => ["https://issuer.test"],
  identify: (auth, props) => {
    if (props.broken) throw new Error("identify is misconfigured");
    return auth.userId;
  },
  validateToken: () => async (resource, token) => {
    // A check that cannot decide: the resource server must fail closed (503).
    if (token === THROWING_TOKEN) throw new Error("token check unavailable");
    // A valid token whose props make the fixture's identify throw.
    if (token === "tok-broken") {
      return { props: { broken: true }, audience: resource, userId: "alice", clientId: "test-client", scope: [] };
    }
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
    // Create a host-signed board and send one message on it, over RPC.
    if (request.method === "POST" && url.pathname === "/test/signed") {
      const { board, key } = await createBoard(env.SIGNED);
      const sent = await env.SIGNED.getByName(board).send("alice", {
        v: 1,
        board,
        message_id: "m1",
        recipient: "bob",
        kind: "message",
        payload: {},
      });
      return Response.json({ board, key, sent });
    }
    const hook = /^\/test\/boards\/([^/]+)\/(knobs|dump)$/.exec(url.pathname);
    if (hook) {
      const [, board, what] = hook as unknown as [string, string, string];
      const stub = env.BOARDS.getByName(board) as unknown as Board;
      if (what === "knobs" && request.method === "POST") {
        await stub.knobs(board, (await request.json()) as Knobs);
        return new Response(null, { status: 204 });
      }
      if (what === "dump" && request.method === "GET") return Response.json(await stub.dump());
    }
    return app.fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
