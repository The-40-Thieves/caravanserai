// The RPC surface of a board object, as the Worker and deployments call it.
// Its own module, with no Workers-only imports, so Bun-side code can use it.

type Json = Record<string, unknown>;

export interface BoardRpc {
  create(): Promise<{ board: string; key: string }>;
  send(agent: string, envelope: unknown): Promise<Json>;
  inbox(agent: string, limit?: number): Promise<Json>;
  ack(agent: string, epoch: string, through: number): Promise<Json>;
  ready(agent: string, limit?: number): Promise<Json>;
  sweep(): Promise<Json>;
}
