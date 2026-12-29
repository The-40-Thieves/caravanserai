// The checks of spec/v1.md section 8.5 on the receipts that a run has seen.
// verifyChain (verify.ts) wants every receipt from seq 1 on. From outside,
// only those that name one of the run's agents can be seen, on a board that
// may be older than the run.

import { canonicalize, type Value } from "@caravanserai/jcs";
import { b64url, H, RECEIPT_DOMAIN, strictPoint, verifySig } from "../verify";

/** A receipt, and the envelope it came with if there was one. */
export interface Row {
  receipt: Value;
  envelope?: Value;
}

export type Segment =
  | { ok: true; receipts: number; links: number; unseen: number; first: number }
  | { ok: false; check: number; message: string };

const ZERO = `sha256:${"0".repeat(64)}`;

/**
 * Verify the receipts of `rows`, in any order, against the trusted board key.
 * `prev` is compared only where two seqs touch: `links` counts those places
 * and `unseen` the seqs that nobody saw. A failure has the number of the
 * first check that fails.
 */
export async function verifySegment(rows: readonly Row[], key: string, board: string): Promise<Segment> {
  const fail = (check: number, message: string): Segment => ({ ok: false, check, message });
  const raw = key.startsWith("ed25519:") ? b64url(key.slice(8), 32) : undefined;
  if (!raw || !strictPoint(raw)) return fail(1, "the trusted key is not a key_id");

  const receipts = rows.map((row) => row.receipt as Record<string, Value>);
  for (const r of receipts) if (r.key !== key) return fail(1, `seq ${r.seq}: key is not the board key`);
  for (const r of receipts) if (r.v !== 1 || r.board !== board) return fail(2, `seq ${r.seq}: v or board`);
  const start = receipts.find((r) => r.seq === 1);
  if (start && start.prev !== ZERO) return fail(3, "seq 1: prev is not all zeros");

  // Several agents may have seen one receipt.
  const bySeq = new Map<number, Record<string, Value>>();
  for (const r of receipts) {
    if (!Number.isSafeInteger(r.seq) || (r.seq as number) < 1) return fail(4, `${r.seq} is no seq`);
    const known = bySeq.get(r.seq as number);
    if (known && canonicalize(known) !== canonicalize(r)) return fail(4, `seq ${r.seq}: two different receipts`);
    bySeq.set(r.seq as number, r);
  }
  const seqs = [...bySeq.keys()].sort((a, b) => a - b);

  const bodies = new Map([...bySeq].map(([seq, { sig: _, ...body }]) => [seq, body]));
  let links = 0;
  for (const seq of seqs) {
    const before = bodies.get(seq - 1);
    if (!before) continue;
    if (bodies.get(seq)!.prev !== (await H(before))) return fail(5, `seq ${seq}: prev is not the hash of the receipt before it`);
    links++;
  }
  for (const seq of seqs) {
    if (!(await verifySig(key, RECEIPT_DOMAIN + canonicalize(bodies.get(seq)!), bySeq.get(seq)!.sig))) return fail(6, `seq ${seq}: sig`);
  }
  for (const { receipt, envelope } of rows) {
    const { seq, envelope: hash } = receipt as Record<string, Value>;
    if (envelope !== undefined && hash !== (await H(envelope))) return fail(7, `seq ${seq}: envelope is not the hash of the envelope it came with`);
  }
  const first = seqs[0] ?? 0;
  return { ok: true, receipts: seqs.length, links, unseen: seqs.length === 0 ? 0 : seqs.at(-1)! - first + 1 - seqs.length, first };
}
