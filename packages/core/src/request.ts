// What the HTTP handlers share about a request: what a token check answers, a
// body read within a limit, and the refusal of a URL that does not parse. No
// Bun or Workers APIs.

/** The spec's agent_id grammar (section 2). `@board` and other board names never match. */
const AGENT_ID = /^[A-Za-z0-9._:/+-][A-Za-z0-9._:@/+-]{0,255}$/;

/** What a token check verified. */
export interface Verified {
  /** The agent id the token speaks for. */
  agent: string;
  /**
   * When the token expires, in seconds since the Unix epoch (a JWT's
   * `exp`). A wake stream closes then, and an `inbox` call that waits ends
   * without a page. Absent: the token does not expire.
   */
  expiresAt?: number;
  /**
   * The only boards the check accepted the token for. A call that names
   * another is refused. Absent: every board of the host.
   */
  boards?: readonly string[];
  /**
   * Set by a check that can stop accepting the token before it expires. A
   * wake stream closes then, and an `inbox` call that waits ends without a page.
   */
  standing?: TokenStanding;
}

/**
 * What a check says of a token after it accepted it. A handle in place of
 * the token: whoever holds a connection open, a wake stream or the request
 * of an `inbox` call that waits, asks this and is told of each change.
 */
export interface TokenStanding {
  /**
   * What the check verifies for the token now, or undefined once it would
   * refuse it or name another agent. Not a promise, so nothing changes
   * between the answer and what its caller does next.
   */
  current(): Verified | undefined;
  /** Call `listener` after each change that can alter `current`. Returns the unsubscribe function. */
  onChange(listener: () => void): () => void;
  /**
   * The `expiresAt` of the answer this handle came with. A check that wraps
   * another may answer with one of its own beside the inner check's handle:
   * the two differ then, and the wrapper's limit holds whatever `current`
   * says later. Without it, any `expiresAt` in the answer is such a limit.
   */
  expiresAt?: number;
}

/** A token check's answer: what it verified, the agent id alone, or undefined to refuse. */
export type TokenResult = string | Verified | undefined;

/**
 * The check's answer in full, or undefined for a token to refuse: an agent
 * outside the grammar, an expiry that is not a number, or a token accepted
 * for boards other than `board`, when the caller knows which it is.
 */
export function verified(result: TokenResult, board?: string): Verified | undefined {
  const v = typeof result === "string" ? { agent: result } : result;
  if (!v || typeof v.agent !== "string" || !AGENT_ID.test(v.agent)) return undefined;
  if (v.expiresAt !== undefined && !Number.isFinite(v.expiresAt)) return undefined;
  if (board !== undefined && v.boards && !v.boards.includes(board)) return undefined;
  return v;
}

/**
 * The most bytes the MCP and A2A endpoints read of a request body: the MCP
 * library's own limit. Give Bun.serve twice this as `maxRequestBodySize`:
 * its default takes in up to 128 MiB, and at this same limit it refuses a
 * larger body itself, with no `too_large` for the client to read.
 */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Give each chunk of the request body to `take`, in order. False when the
 * body is over `limit` bytes: a declared length over it is refused before
 * any read, and an undeclared one as soon as the limit is passed; the rest
 * is not read.
 */
async function readWithin(req: Request, limit: number, take: (chunk: Uint8Array) => void): Promise<boolean> {
  if (Number(req.headers.get("content-length")) > limit) return false;
  if (!req.body) return true;
  const reader = req.body.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return true;
    size += value.byteLength;
    if (size > limit) {
      // Not awaited: the refusal does not wait for the sender.
      reader.cancel().catch(() => {});
      return false;
    }
    take(value);
  }
}

/** The request body as text, or undefined when it is over `limit` bytes (`readWithin`). */
export async function readBody(req: Request, limit: number): Promise<string | undefined> {
  const decoder = new TextDecoder();
  let text = "";
  const whole = await readWithin(req, limit, (chunk) => (text += decoder.decode(chunk, { stream: true })));
  return whole ? text + decoder.decode() : undefined;
}

/** The request body's exact bytes, or undefined when it is over `limit` bytes (`readWithin`). */
export async function readBytes(req: Request, limit: number): Promise<Uint8Array | undefined> {
  const chunks: Uint8Array[] = [];
  if (!(await readWithin(req, limit, (chunk) => chunks.push(chunk)))) return undefined;
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/**
 * The answer to a request whose URL does not parse. Bun puts the Host header
 * into the URL as the client sent it, so a malformed one gets this far.
 */
export function badUrl(): Response {
  return new Response("bad request", { status: 400 });
}

/** The answer to a body over `limit` bytes. */
export function tooLarge(limit: number): Response {
  return Response.json({ error: "too_large", message: `the request body is over ${limit} bytes`, details: { limit } }, { status: 413 });
}
