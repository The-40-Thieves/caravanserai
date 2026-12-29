// The Durable Object host for caravanserai boards (THE-1922). A deployment's
// entry module exports the board object class and the Worker:
//
//   import wasm from "./caravanserai_core_wasm.wasm";
//   export const Board = boardObject({ wasm, policy });
//   export default boardWorker({ boards: (env) => env.BOARDS, origin: "https://...", ... });
//
// `policy` is a function of the board and the environment, or a source that
// each object reads again while it runs (storedPolicy in
// @caravanserai/standalone).

import { ulid } from "@caravanserai/core/ulid";
import type { BoardRpc } from "./object";

export { CHANNEL, CLOSE, Hub, parseCursor, type Cursor, type HubSocket } from "@caravanserai/core/hub";
export { MAX_EXPORT_BYTES } from "./export-size";
export type { ServerNameOption } from "./name";
export type { OriginOption } from "./origin";
export { AGENT_HEADER, EXPIRES_HEADER, boardObject, closedSocket, movedRefusal, parseRefusal, type BoardObjectClass, type BoardObjectOptions, type BoardRpc, type PolicySource } from "./object";
export type { HoldStub } from "./held";
export { boardTasks, boardTools } from "./tools";
export { boardWorker, toolServer, type BoardWorkerOptions } from "./worker";

/** Create a board: a new ULID unless one is given. Refused if it exists. */
export function createBoard(
  boards: DurableObjectNamespace<BoardRpc & Rpc.DurableObjectBranded>,
  id: string = ulid(),
): Promise<{ board: string; key: string }> {
  return boards.getByName(id).create();
}
