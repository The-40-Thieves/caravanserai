// The tokenless home record route (spec section 12.3): every home, and
// every former home, serves its newest home record at
// `GET /boards/{board}/home` without a token. A reader checks the record
// against the board key it already trusts, so serving it needs no auth.

import { UnknownBoard } from "./host";
import { badUrl } from "./request";

/** What the route needs from a host. BoardHost implements it. */
export interface HomeHost {
  /** The newest home record for the board, canonical JSON. Throws UnknownBoard for a board not here. */
  home(board: string): Promise<string>;
}

const PATH = /\/boards\/([^/]+)\/home$/;

/**
 * A fetch handler for `GET` and `HEAD /boards/{board}/home`. It answers
 * only requests on that path and resolves to undefined for any other, so it
 * composes with other handlers: `(await home(req)) ?? mcp(req)`.
 *
 * 200 with the record as application/json; 404 `wrong_board` for a board
 * this host does not have; 405 for other methods; 400 for a request whose URL
 * does not parse, whatever its path; 503 with a fixed message when the host
 * fails to produce a record. Why it failed goes to `onError` only (default:
 * console.error): anyone may call this route.
 */
export function homeHandler(host: HomeHost, options: { onError?: (error: unknown, board: string) => void } = {}): (req: Request) => Promise<Response | undefined> {
  return async (req) => {
    const url = URL.parse(req.url);
    if (!url) return badUrl();
    const m = PATH.exec(url.pathname);
    if (!m) return undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      return Response.json(
        { error: "method_not_allowed", message: `${req.method} is not allowed here` },
        { status: 405, headers: { Allow: "GET, HEAD" } },
      );
    }
    const board = m[1]!;
    const head = req.method === "HEAD";
    let record: string;
    try {
      record = await host.home(board);
    } catch (e) {
      const unknown = e instanceof UnknownBoard;
      if (!unknown) {
        try {
          (options.onError ?? ((err, b) => console.error(`board ${b}: home record failed`, err)))(e, board);
        } catch {
          // A broken reporter must not turn the 503 into a failed request.
        }
      }
      const [status, body] = unknown
        ? [404, { error: "wrong_board", message: `board ${board} is not hosted here` }]
        : [503, { error: "unavailable", message: "home record unavailable" }];
      return head ? new Response(null, { status }) : Response.json(body, { status });
    }
    const headers = { "content-type": "application/json" };
    return new Response(head ? null : record, { status: 200, headers });
  };
}
