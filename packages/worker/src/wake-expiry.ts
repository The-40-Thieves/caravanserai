// Wake sockets last no longer than the tokens that opened them. Each socket
// keeps its token's expiry as its attachment, which survives hibernation. No
// Workers imports, so it runs (and is tested) anywhere.

import { CLOSE, expiryMs as wholeMs } from "@caravanserai/core/hub";

/** What this needs of a WebSocket. */
export interface ExpiringSocket {
  readonly readyState: number;
  close(code: number, reason: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

/** WebSocket.readyState of a socket that is not closing or closed. */
const OPEN = 1;

/** A token expiry in seconds, as the Worker sends it, in whole milliseconds; undefined if it is no number. */
export function expiryMs(seconds: string): number | undefined {
  const ms = seconds.trim() === "" ? Number.NaN : wholeMs(Number(seconds));
  return Number.isFinite(ms) ? ms : undefined;
}

/** Record when the token that opened `socket` expires (ms). */
export function attach(socket: ExpiringSocket, expiresAt: number): void {
  socket.serializeAttachment({ expiresAt });
}

function expiryOf(socket: ExpiringSocket): number | undefined {
  const expiresAt = (socket.deserializeAttachment() as { expiresAt?: unknown } | null)?.expiresAt;
  return typeof expiresAt === "number" ? expiresAt : undefined;
}

/**
 * The sockets still open on a token that is good at `now`. Any whose token
 * has expired is closed with 4401. A socket still closing is left out: its
 * client may never finish the close.
 */
export function live<S extends ExpiringSocket>(sockets: Iterable<S>, now: number): S[] {
  const good: S[] = [];
  for (const socket of sockets) {
    if (socket.readyState !== OPEN) continue;
    if ((expiryOf(socket) ?? Number.POSITIVE_INFINITY) > now) good.push(socket);
    else socket.close(CLOSE.unauthorized, "token expired");
  }
  return good;
}

/** The earliest expiry (ms) among the open sockets, or null when none expires. */
export function nextExpiry(sockets: Iterable<ExpiringSocket>): number | null {
  let next: number | null = null;
  for (const socket of sockets) {
    const at = socket.readyState === OPEN ? expiryOf(socket) : undefined;
    if (at !== undefined && (next === null || at < next)) next = at;
  }
  return next;
}
