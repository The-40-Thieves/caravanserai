// The wake-event hub: the server side of the partyline v1 wire protocol
// (https://github.com/sagikazarmark/partyline, docs/protocol.md), in log mode,
// so the per-machine daemon reads it with partyline-client unchanged.
//
// One channel per recipient agent ("one audience per channel"): an agent's
// socket receives only its own wake events. Events live in the board's own
// SQLite, written in the same turn as the write that produced them, and the
// output gate holds each frame until that storage write is confirmed.
//
// The hub knows nothing of its runtime: it takes a Store and a way to find a
// channel's open sockets. Both hosts use it: the Durable Object host on
// ctx.storage.sql, the Bun host (wake.ts) on each board's bun:sqlite file.

import type { Store } from "./board";
import { type Metrics, observe } from "./metrics";

/** The partyline channel name for wake events. */
export const CHANNEL = "wake";

/** Retention: the most events a channel keeps, and how long it keeps them. */
export const RETAIN_EVENTS = 1_000;
export const RETAIN_MS = 24 * 60 * 60 * 1_000;
/** The largest gap a reconnect replays; a larger one gets Reset. */
export const REPLAY_BUDGET = 1_000;

/** Close codes of protocol section "Close codes". */
export const CLOSE = {
  malformed: 4400,
  unauthorized: 4401,
  forbidden: 4403,
  version: 4426,
} as const;

/**
 * The first whole millisecond at which a token that expires at `seconds` is
 * no longer good. Seconds made from whole milliseconds give those back:
 * times 1000 alone, they can land just beside them.
 */
export function expiryMs(seconds: number): number {
  const near = Math.round(seconds * 1_000);
  return near / 1_000 === seconds ? near : Math.ceil(seconds * 1_000);
}

/** What the hub needs from a socket. */
export interface HubSocket {
  /** Exactly `false` says the frame was held back, and then it does not count as delivered. */
  send(message: string): unknown;
}

export interface Cursor {
  epoch: number;
  seq: number;
}

/** 2^53, the bound of an epoch and of every sequence number. */
const LIMIT = 2 ** 53;

/** Parse `{epoch}.{seq}`. Undefined for anything malformed or out of range. */
export function parseCursor(text: string): Cursor | undefined {
  const m = /^([1-9][0-9]{0,15})\.(0|[1-9][0-9]{0,15})$/.exec(text);
  if (!m) return undefined;
  const epoch = Number(m[1]);
  const seq = Number(m[2]);
  if (epoch >= LIMIT || seq >= LIMIT) return undefined;
  return { epoch, seq };
}

function format(c: Cursor): string {
  return `${c.epoch}.${c.seq}`;
}

/** A random epoch in [1, 2^53). */
function newEpoch(): number {
  const [hi, lo] = crypto.getRandomValues(new Uint32Array(2)) as unknown as [number, number];
  return ((hi & 0x1f_ffff) * 2 ** 32 + lo) || 1;
}

export class Hub {
  readonly #store: Store;
  readonly #sockets: (channel: string) => Iterable<HubSocket>;
  readonly #now: () => number;
  readonly #onError: (error: unknown) => void;
  readonly #inTransaction: (() => boolean) | undefined;
  readonly #metrics: Metrics | undefined;

  constructor(
    store: Store,
    sockets: (channel: string) => Iterable<HubSocket>,
    options: {
      now?: () => number;
      onError?: (error: unknown) => void;
      /**
       * Whether a transaction is open on the store. When given, publish()
       * refuses to run inside one, as it would send a frame for an event
       * the transaction could still roll back. Use append() inside the
       * transaction and deliver() once it commits instead.
       */
      inTransaction?: () => boolean;
      /** Counts events published and frames delivered (metrics.ts). */
      metrics?: Metrics;
    } = {},
  ) {
    this.#store = store;
    this.#sockets = sockets;
    this.#now = options.now ?? (() => Date.now());
    this.#onError = options.onError ?? ((e) => console.error("wake hub", e));
    this.#inTransaction = options.inTransaction;
    this.#metrics = options.metrics;
    store.transaction(() => {
      store.sql(
        "CREATE TABLE IF NOT EXISTS _pl_channels (id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, head INTEGER NOT NULL) WITHOUT ROWID",
        [],
      );
      store.sql(
        "CREATE TABLE IF NOT EXISTS _pl_events (channel TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY (channel, seq)) WITHOUT ROWID",
        [],
      );
    });
  }

  /** The channel's head, creating the channel (and its epoch) if new. */
  head(channel: string): Cursor {
    return this.#store.transaction(() => this.#channel(channel));
  }

  /**
   * Append one event to a channel and send it to every open socket on it.
   * Returns its sequence number. Call it only outside any transaction on the
   * store: the frame goes out at once, so an enclosing transaction that
   * rolled back would leave subscribers holding an event that never was.
   */
  publish(channel: string, event: unknown): number {
    if (this.#inTransaction?.()) {
      throw new Error("Hub.publish inside a transaction: append() there and deliver() after the commit");
    }
    const { seq, frame } = this.append(channel, event);
    this.deliver(channel, frame);
    return seq;
  }

  /**
   * The storage half of publish: append one event to a channel and return
   * its sequence number and the frame to deliver. It runs in its own
   * transaction, nested in the caller's if there is one, so a host can
   * store the event with the write that produced it and deliver the frame
   * only once that write has committed.
   */
  append(channel: string, event: unknown): { seq: number; frame: string } {
    const text = JSON.stringify(event);
    const seq = this.#store.transaction(() => {
      const head = this.#channel(channel);
      const seq = head.seq + 1;
      const now = this.#now();
      this.#store.sql("UPDATE _pl_channels SET head = ? WHERE id = ?", [seq, channel]);
      this.#store.sql("INSERT INTO _pl_events (channel, seq, at, event) VALUES (?, ?, ?, ?)", [channel, seq, now, text]);
      this.#store.sql("DELETE FROM _pl_events WHERE channel = ? AND (seq <= ? OR at < ?)", [
        channel,
        seq - RETAIN_EVENTS,
        now - RETAIN_MS,
      ]);
      return seq;
    });
    return { seq, frame: `{"t":"event","seq":${seq},"event":${text}}` };
  }

  /**
   * The delivery half of publish: send a frame from append() to every open
   * socket on the channel. Called once per event after its write commits,
   * so this is where the event counts as published: an append whose
   * transaction rolls back never counts.
   */
  deliver(channel: string, frame: string): void {
    observe(this.#metrics, (m) => m.wakePublished.inc({}));
    for (const socket of this.#sockets(channel)) {
      try {
        if (socket.send(frame) !== false) observe(this.#metrics, (m) => m.wakeDelivered.inc({}));
      } catch (e) {
        // A socket that is closing cannot take the frame; its client
        // reconnects from its cursor and gets the event by replay.
        this.#onError(e);
      }
    }
  }

  /**
   * Start a connection: Hello, then what the protocol's "What follows Hello"
   * table asks for. Everything is sent before this returns, so no publish
   * can land between the replay and live events.
   */
  open(socket: HubSocket, channel: string, cursor: Cursor | undefined): void {
    const { head, backlog } = this.#store.transaction(() => {
      const head = this.#channel(channel);
      return { head, backlog: cursor ? this.#backlog(channel, head, cursor) : [] };
    });
    socket.send(JSON.stringify({ t: "hello", v: 1, mode: "log", head: format(head) }));
    if (backlog === "reset") {
      socket.send(JSON.stringify({ t: "reset", head: format(head) }));
      return;
    }
    for (const [seq, text] of backlog) {
      if (socket.send(`{"t":"event","seq":${seq},"event":${text}}`) !== false) observe(this.#metrics, (m) => m.wakeDelivered.inc({}));
    }
  }

  #channel(channel: string): Cursor {
    const rows = this.#store.sql("SELECT epoch, head FROM _pl_channels WHERE id = ?", [channel]);
    if (rows[0]) return { epoch: rows[0][0] as number, seq: rows[0][1] as number };
    const epoch = newEpoch();
    this.#store.sql("INSERT INTO _pl_channels (id, epoch, head) VALUES (?, ?, 0)", [channel, epoch]);
    return { epoch, seq: 0 };
  }

  /** The events after `cursor`, or "reset" when they cannot be replayed whole. */
  #backlog(channel: string, head: Cursor, cursor: Cursor): [number, string][] | "reset" {
    if (cursor.epoch !== head.epoch || cursor.seq > head.seq) return "reset";
    const missing = head.seq - cursor.seq;
    if (missing === 0) return [];
    if (missing > REPLAY_BUDGET) return "reset";
    const rows = this.#store.sql(
      "SELECT seq, event FROM _pl_events WHERE channel = ? AND seq > ? ORDER BY seq",
      [channel, cursor.seq],
    ) as [number, string][];
    // Every missed event must still be retained, with no gap.
    if (rows.length !== missing || rows[0]?.[0] !== cursor.seq + 1) return "reset";
    return rows;
  }
}
