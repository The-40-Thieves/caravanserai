// How large a board's export will be, worked out before the move commits: a
// moved board takes no more writes, so one whose export cannot be handed over
// would be lost to both homes. Shared by both hosts; no Bun or Workers APIs.

import type { SqlValue } from "./index";

/** The export's frame, and the `board.move` envelope and receipt the move itself adds. */
const FRAME_BYTES = 4_096;

/** Every table the core exports (crates/core/src/home.rs). */
const TABLES = ["messages", "receipts", "deliveries", "cursors", "cards", "card_edges"];

/**
 * The size of the board's export, never less than the real one: its UTF-8
 * bytes, or its bytes as Workers RPC serializes it if that is more (two for each
 * UTF-16 unit of a string with any character past Latin-1). Rows are read
 * one at a time, and reading stops once the size is over `max`.
 */
export function exportSize(rows: (sql: string) => Iterable<SqlValue[]>, max: number): number {
  const encoder = new TextEncoder();
  let bytes = FRAME_BYTES;
  let units = FRAME_BYTES;
  let wide = false;
  const size = () => (wide ? Math.max(bytes, units * 2) : bytes);
  for (const table of TABLES) {
    for (const row of rows(`SELECT * FROM ${table}`)) {
      // The row as the export writes it, and a comma.
      const text = JSON.stringify(row);
      units += text.length + 1;
      bytes += encoder.encode(text).length + 1;
      wide ||= /[^\u0000-\u00ff]/.test(text);
      if (size() > max) return size();
    }
  }
  return size();
}
