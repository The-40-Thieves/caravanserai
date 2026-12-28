// Wake sockets last no longer than the tokens that opened them, nor than the
// longest life the deployment gives a stream: a client that connects again
// has its token checked again, so the stream of a removed token ends. Each
// socket keeps both times as its attachment, which survives hibernation, and
// nothing about the token itself. No Workers imports, so it runs (and is
// tested) anywhere.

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

/** RFC 6455's "service restart": a client connects again, with its last cursor. */
const CONNECT_AGAIN = 1012;

/** The `wakeStreamMs` option, checked, or its default. */
export function checkWakeStream(ms: number | null | undefined): number | null {
  if (ms === undefined) return 600_000;
  if (ms !== null && (!Number.isSafeInteger(ms) || ms < 1_000 || ms > 86_400_000)) {
    throw new RangeError("wakeStreamMs must be null or a whole number from 1000 to 86400000");
  }
  return ms;
}

/** When a socket ends, in milliseconds: with its token, and at the end of its longest life. */
export interface Times {
  expiresAt?: number;
  until?: number;
}

/** A token expiry in seconds, as the Worker sends it, in whole milliseconds; undefined if it is no number. */
export function expiryMs(seconds: string): number | undefined {
  const ms = seconds.trim() === "" ? Number.NaN : wholeMs(Number(seconds));
  return Number.isFinite(ms) ? ms : undefined;
}

/** Record when `socket` ends. Nothing is attached when it has no end. */
export function attach(socket: ExpiringSocket, { expiresAt, until }: Times): void {
  if (expiresAt === undefined && until === undefined) return;
  socket.serializeAttachment({ ...(expiresAt !== undefined && { expiresAt }), ...(until !== undefined && { until }) });
}

/**
 * When `socket` ends, Infinity for never. Where streams have a longest life
 * (`limited`), a socket with none recorded was opened by an older build, and
 * counts as past it. Where they have none, a recorded one is ignored.
 */
function endOf(socket: ExpiringSocket, limited: boolean): Required<Times> {
  const { expiresAt, until } = (socket.deserializeAttachment() ?? {}) as { expiresAt?: unknown; until?: unknown };
  return {
    expiresAt: typeof expiresAt === "number" ? expiresAt : Number.POSITIVE_INFINITY,
    until: !limited ? Number.POSITIVE_INFINITY : typeof until === "number" ? until : 0,
  };
}

/**
 * The sockets that go on at `now`. One whose token has expired is closed
 * with 4401; where streams have a longest life (`limited`), one past it is
 * closed with 1012, and its client connects again. A socket still closing is
 * left out: its client may never finish the close.
 */
export function live<S extends ExpiringSocket>(sockets: Iterable<S>, now: number, limited = false): S[] {
  const good: S[] = [];
  for (const socket of sockets) {
    if (socket.readyState !== OPEN) continue;
    const { expiresAt, until } = endOf(socket, limited);
    if (expiresAt <= now) socket.close(CLOSE.unauthorized, "token expired");
    else if (until <= now) socket.close(CONNECT_AGAIN, "connect again");
    else good.push(socket);
  }
  return good;
}

/** The earliest end (ms) among the open sockets, or null when none ends. `limited` as in `live`. */
export function nextExpiry(sockets: Iterable<ExpiringSocket>, limited = false): number | null {
  let next: number | null = null;
  for (const socket of sockets) {
    if (socket.readyState !== OPEN) continue;
    const { expiresAt, until } = endOf(socket, limited);
    const at = Math.min(expiresAt, until);
    if (at !== Number.POSITIVE_INFINITY && (next === null || at < next)) next = at;
  }
  return next;
}
