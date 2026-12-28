// The RPC surface of a board object, as the Worker and deployments call it.
// Its own module, with no Workers-only imports, so Bun-side code can use it.

import type { CardListQuery } from "@caravanserai/core/tools";

type Json = Record<string, unknown>;

export interface BoardRpc {
  create(): Promise<{ board: string; key: string }>;
  send(agent: string, envelope: unknown): Promise<Json>;
  inbox(agent: string, limit?: number): Promise<Json>;
  ack(agent: string, epoch: string, through: number): Promise<Json>;
  ready(agent: string, limit?: number): Promise<Json>;
  /** One whole card, if `agent` may see it, else `unknown_card`. */
  getCard(agent: string, card: string): Promise<Json>;
  /** One page of the cards `getCard` would show `agent`, by ID. */
  listCards(agent: string, query: CardListQuery): Promise<Json>;
  /** The agent's ID, inbox position and own policy edges. */
  whoami(agent: string): Promise<Json>;
  /**
   * The cards `agent` may see, for the A2A projection: its own cards as a
   * party and its `ready` list (`cards` in the core). Read-only.
   */
  cards(agent: string, query: { card?: string; state?: string; after_updated?: number; after?: string; limit?: number }): Promise<Json>;
  /** Whether this board was created here (live or moved). Never loads the key. */
  hosted(): Promise<boolean>;
  sweep(): Promise<Json>;
  /** The new home's locator once the board has moved, else null. Never loads the key. */
  moved(): Promise<string | null>;
  /**
   * The newest home record, canonical JSON; null for a board not hosted
   * here. The first one is signed for `locator`; with none given, only a
   * record already signed is returned.
   */
  home(locator?: string): Promise<string | null>;
  /**
   * On the new home, before the move: the key a board moving here is
   * sealed to (F-11), with the largest export this home takes:
   * `x25519:<base64url>;max-export=<bytes>`. Repeated, the same key.
   */
  prepareImport(): Promise<string>;
  /**
   * Move the board to `locator` (`from`: this home's own locator); the
   * export and record for the new home, and the seed sealed to `to` (the
   * new home's prepareImport() key) if the board has one. A board with a
   * seed refuses to move without `to`, and one whose export is too large to
   * hand over, or larger than `to` says, refuses to move at all. Repeated for the same locator
   * before `releaseKey`, it exports again.
   */
  move(locator: string, from?: string, to?: string): Promise<{ export: string; record: string; sealedSeed?: string }>;
  /**
   * Create this board from a moved board's export, as its home at
   * `locator`. `sealedSeed`, as `move` returns it; it opens only with this
   * object's prepareImport() key, for this board and `locator`.
   */
  import(board: string, exportText: string, locator: string, sealedSeed?: string): Promise<{ board: string; key: string; record: string }>;
  /** Delete the moved board's seed. Refused on a board that has not moved. */
  releaseKey(): Promise<void>;
}
