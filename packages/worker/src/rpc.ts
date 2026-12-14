// The RPC surface of a board object, as the Worker and deployments call it.
// Its own module, with no Workers-only imports, so Bun-side code can use it.

type Json = Record<string, unknown>;

export interface BoardRpc {
  create(): Promise<{ board: string; key: string }>;
  send(agent: string, envelope: unknown): Promise<Json>;
  inbox(agent: string, limit?: number): Promise<Json>;
  ack(agent: string, epoch: string, through: number): Promise<Json>;
  ready(agent: string, limit?: number): Promise<Json>;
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
  /** The newest home record, canonical JSON; null for a board not hosted here. */
  home(locator: string): Promise<string | null>;
  /**
   * Move the board to `locator` (`from`: this home's own locator); the
   * export and record for the new home, and the seed if the board has one.
   * Repeated for the same locator before `releaseKey`, it exports again.
   * `seed` is the 32-byte Ed25519 seed as 64 lowercase hex digits.
   */
  move(locator: string, from?: string): Promise<{ export: string; record: string; seed?: string }>;
  /**
   * Create this board from a moved board's export, as its home at
   * `locator`. `seed`, as `move` returns it: 64 lowercase hex digits.
   */
  import(board: string, exportText: string, locator: string, seed?: string): Promise<{ board: string; key: string; record: string }>;
  /** Delete the moved board's seed. Refused on a board that has not moved. */
  releaseKey(): Promise<void>;
}
