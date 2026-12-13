// ULIDs for board ids: 48-bit millisecond time, then 80 random bits, in
// Crockford base 32. Portable: used by the Bun host and the Worker host.

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The shape of a board id. */
export const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** A new ULID: 48-bit millisecond time, then 80 random bits. */
export function ulid(now = Date.now()): string {
  let out = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    out = CROCKFORD[t % 32] + out;
    t = Math.floor(t / 32);
  }
  for (const b of crypto.getRandomValues(new Uint8Array(16))) out += CROCKFORD[b % 32];
  return out;
}
