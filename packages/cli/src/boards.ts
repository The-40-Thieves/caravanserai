// The boards of a setup: what their stores say about where they live, read
// beside a running server, and the host that opens them.

import { constants, Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { movedTo, type Store, storedHomeRecord } from "@caravanserai/core/board";
import { BoardHost, type HostOptions } from "@caravanserai/core/host";
import { CliError, errorCode, reason } from "./output";

/** Where a board lives, from its store. */
export interface Place {
  board: string;
  /** What its newest home record names. Absent while it has signed none. */
  record?: { board: string; key: string; home: string };
  /** The new home, if the board has moved away. */
  movedTo?: string;
}

/** The names in the directory of the boards. */
export function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (e) {
    throw new CliError(`${dir} cannot be read (${errorCode(e) ?? reason(e)})`);
  }
}

/**
 * The place of every board in `dir`, in the order of their ids, and the
 * boards whose store cannot be read. It changes nothing and takes no lock on
 * the directory, so it works while a server runs there.
 */
export function readPlaces(dir: string): { places: Place[]; failed: Map<string, string> } {
  const places: Place[] = [];
  const failed = new Map<string, string>();
  const boards = namesIn(dir).flatMap((name) => /^([0-9A-HJKMNP-TV-Z]{26})\.sqlite$/.exec(name)?.[1] ?? []);
  for (const board of boards.sort((a, b) => (a < b ? -1 : 1))) {
    try {
      if (existsSync(join(dir, `${board}.importing`))) throw new Error("its import here is not finished");
      places.push(readPlace(dir, board));
    } catch (e) {
      failed.set(board, reason(e));
    }
  }
  return { places, failed };
}

/**
 * Open a store for reading alone. A store that is open somewhere, or was when
 * its program was killed, has a log beside it, and is read with it. One with
 * no log is all in its one file: `immutable` reads that without making a log,
 * which would stay behind, and which a read-only disk cannot take.
 */
function openStore(path: string): Database {
  if (existsSync(`${path}-wal`)) return new Database(path, { readonly: true });
  const slashed = process.platform === "win32" ? path.replaceAll("\\", "/") : path;
  const uri = `file://${slashed.startsWith("/") ? "" : "/"}${slashed.replace(/[%?#]/g, encodeURIComponent)}?immutable=1`;
  return new Database(uri, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
}

function readPlace(dir: string, board: string): Place {
  const db = openStore(join(dir, `${board}.sqlite`));
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const store: Store = {
      sql: (statement, params) => db.query(statement).values(...params) as ReturnType<Store["sql"]>,
      transaction: (fn) => db.transaction(fn)(),
    };
    const text = storedHomeRecord(store);
    const to = movedTo(store);
    const place: Place = { board, ...(to !== undefined && { movedTo: to }) };
    if (text === undefined) return place;
    const { key, home } = JSON.parse(text) as { key: string; home: string };
    return { ...place, record: { board, key, home } };
  } finally {
    db.close();
  }
}

/** Start a host, and say it plainly when another one has the directory. */
export async function openHost(options: HostOptions): Promise<BoardHost> {
  try {
    return await BoardHost.start(options);
  } catch (e) {
    if (/in use by another host/.test(reason(e))) {
      throw new CliError(`${options.dir} is in use: a server is already running on it`);
    }
    throw new CliError(`the boards in ${options.dir} cannot be opened: ${reason(e)}`);
  }
}
