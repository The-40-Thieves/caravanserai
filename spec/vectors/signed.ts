// The signed vectors: signatures.json, receipts.json, homes.json and
// frames.json. generate.ts writes and checks them.
//
// Every `valid` and `check` below is written by hand from spec/v1.md. Nothing
// here runs a verifier, and nothing imports the code that the vectors test.

import { createHash } from "node:crypto";
import * as ed from "./ed25519";
import { oracle, sha } from "./oracle";

type Obj = Record<string, any>;

const utf8 = (s: string) => Buffer.from(s, "utf8");
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const keyId = (pub: Uint8Array) => `ed25519:${b64(pub)}`;
const H = (v: unknown) => `sha256:${sha(oracle(v))}`;

// ---------- test keys: public on purpose ----------

const LABEL = "caravanserai/1 test key ";
const signer = (name: string) => {
  const k = ed.key(createHash("sha256").update(LABEL + name).digest());
  return { ...k, name, id: keyId(k.pub) };
};
type Signer = ReturnType<typeof signer>;
const BOARD_KEY = signer("board");
const OTHER_BOARD_KEY = signer("other board");
const HOME = signer("home machine");
const PEER = signer("peer machine");
const THIRD = signer("third machine");
const signers = [BOARD_KEY, OTHER_BOARD_KEY, HOME, PEER, THIRD].map(({ name, id }) => ({ name, label: LABEL + name, key: id }));

const RECEIPT = "caravanserai/1 receipt\n";
const HOME_RECORD = "caravanserai/1 home\n";
const EXPORT = "caravanserai/1 export\n";
const FRAME = "caravanserai/1 federation\n";

const signed = (k: Signer, domain: string, body: Obj): Obj => ({ ...body, sig: b64(ed.sign(k, utf8(domain + oracle(body)))) });

// ---------- the board every file uses ----------

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const OTHER_BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
const T0 = 1797035468174;
const ZERO = `sha256:${"0".repeat(64)}`;

const envelopes: Obj[] = [
  { v: 1, board: BOARD, message_id: "m1", sender: "alice", recipient: "bob", kind: "message", payload: { text: "hi" } },
  { v: 1, board: BOARD, message_id: "c1-create", sender: "alice", recipient: "@board", kind: "card.create", card: { id: "C1" }, payload: { title: "Write the tables" } },
  { v: 1, board: BOARD, message_id: "c1-claim", sender: "bob", recipient: "@board", kind: "card.claim", card: { id: "C1", generation: 1 }, payload: { lease_ms: 60000 } },
  { v: 1, board: BOARD, message_id: "m2", sender: "bob", recipient: "alice", kind: "message", payload: { text: "\u00e9 \u20ac \u{1f42a}", n: [1.5, 1e-7, 0] } },
];
const cards: (Obj | undefined)[] = [undefined, { id: "C1", generation: 1, lease_epoch: 0 }, { id: "C1", generation: 2, lease_epoch: 1 }, undefined];

/** Receipts 1 to 4, each linked to the one before and signed. `edit` changes a receipt before it is linked and signed. */
function chain(edit: (body: Obj, n: number) => void = () => {}, by: (n: number) => Signer = () => BOARD_KEY): Obj[] {
  let prev = ZERO;
  return envelopes.map((e, i) => {
    const body: Obj = {
      v: 1, board: BOARD, seq: i + 1, sender: e.sender, message_id: e.message_id, envelope: H(e), prev,
      committed_at: T0 + 1000 * i, key: BOARD_KEY.id, ...(cards[i] && { card: cards[i] }),
    };
    edit(body, i + 1);
    prev = H(body);
    return signed(by(i + 1), RECEIPT, body);
  });
}
const good = chain();
const without = ({ sig: _, ...body }: Obj): Obj => body;
/** A copy of `items` with item `n` (from 1) changed and nothing else. */
const change = (items: Obj[], n: number, f: (o: Obj) => Obj) => items.map((o, i) => (i === n - 1 ? f(structuredClone(o)) : o));
const text = (items: Obj[]) => items.map(oracle);
/** The same value in another text: members in reverse, spaces, and every `i` as an escape. */
const loose = (o: Obj) => JSON.stringify(Object.fromEntries(Object.entries(o).reverse()), null, 1).replaceAll("i", "\\u0069");

/** The lowest unused bit of a canonical base64url string, set. */
function unusedBits(s: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  return s.slice(0, -1) + alphabet[alphabet.indexOf(s.at(-1)!) | 1];
}

// ---------- home records, move exports and frames ----------

const home = (host = "a.example", board = BOARD) => `https://${host}/boards/${board}`;
const recordBody = (over: Obj = {}): Obj => ({ v: 1, board: BOARD, key: BOARD_KEY.id, home: home(), since: 1, issued_at: T0, ...over });
const record = (over: Obj = {}, k = BOARD_KEY, domain = HOME_RECORD) => signed(k, domain, recordBody(over));
const exportBody = { v: 1, board: BOARD, home: home("b.example"), epoch: "01JF3Q2Z8X0000000000000001", tables: H({}) };

const A32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A ULID dated `ms`, with the digits of `n` at its end. */
function ulid(ms: number, n: number): string {
  let s = "";
  for (let i = 0; i < 10; i++, ms = Math.floor(ms / 32)) s = A32[ms % 32] + s;
  return s + String(n).padStart(16, "0");
}
const ID = ulid(T0, 1);
const RE = ulid(T0 - 1000, 2);
const frameBody = (type: string, body: Obj, over: Obj = {}): Obj => ({ v: 1, type, from: PEER.id, to: HOME.id, board: BOARD, id: ID, body, ...over });
const forward = { agent: "alice", envelope: envelopes[0]! };

// ---------- signatures.json ----------

/** The message of most cases below: receipt 1, as section 8.3 signs it. */
const M = utf8(RECEIPT + oracle(without(good[0]!)));
const goodSig = ed.sign(BOARD_KEY, M);
const r0 = ed.nonce(BOARD_KEY, M);
const R0 = ed.mul(ed.B, r0);
const mixed = ed.encode(ed.add(BOARD_KEY.A, ed.T8));
const identity = ed.encode(ed.IDENTITY);

/** A signature by the key s B + T8, for the first nonce whose challenge k is `want` mod 8. */
function byMixedKey(want: bigint): Buffer {
  for (let r = r0; ; r++) {
    const R = ed.encode(ed.mul(ed.B, r));
    if (ed.challenge(R, mixed, M) % 8n === want) return ed.join(R, r, BOARD_KEY.s, mixed, M);
  }
}
/** A signature whose standard base64 differs from base64url. */
function withDash(): { message: string; sig: string } {
  for (let n = 1; ; n++) {
    const message = `${RECEIPT}{"n":${n}}`;
    const sig = b64(ed.sign(BOARD_KEY, utf8(message)));
    if (/[-_]/.test(sig)) return { message, sig: sig.replaceAll("-", "+").replaceAll("_", "/") };
  }
}
const dash = withDash();

/** The lowest y from 2 up that no point has. */
const offCurve = (() => { for (let y = 2n; ; y++) if (ed.xOf(y) === undefined) return y; })();
/** The lowest y at or above `from` that a point has. */
const onCurve = (from: bigint) => { for (let y = from; ; y++) if (ed.xOf(y) !== undefined) return y; };
const smallY = onCurve(2n);

const keys = [
  { id: "ordinary", note: "the board key", key: BOARD_KEY.id, valid: true },
  { id: "mixed-order", note: "an ordinary point plus a point of order 8: not small order, so not refused", key: keyId(mixed), valid: true },
  { id: "identity", note: "small order: with this key one signature fits every message", key: keyId(identity), valid: false },
  { id: "order-8", note: "small order", key: keyId(ed.encode(ed.T8)), valid: false },
  { id: "non-canonical-y", note: `y is written as p + ${smallY}, not ${smallY}. Not small order`, key: keyId(ed.bytes32(ed.P + smallY)), valid: false },
  { id: "non-canonical-y-sign", note: "the same, with the sign bit of x set", key: keyId(ed.bytes32((ed.P + smallY) | (1n << 255n))), valid: false },
  { id: "y-below-p", note: `y is p - ${smallY}, close below the limit`, key: keyId(ed.bytes32(ed.P - smallY)), valid: true },
  { id: "y-high-bytes", note: "the first and the last byte are those of p, but the second is lower, so y is below p", key: keyId(ed.bytes32(onCurve(ed.P - 256n))), valid: true },
  { id: "negative-zero-x", note: "x is 0 and its sign bit is set. Also small order, as both points with x = 0 are", key: keyId(ed.bytes32(1n | (1n << 255n))), valid: false },
  { id: "not-on-curve", note: `no point has y = ${offCurve}`, key: keyId(ed.bytes32(offCurve)), valid: false },
  { id: "unused-bits", note: "the last character has an unused bit set", key: unusedBits(BOARD_KEY.id), valid: false },
  { id: "padding", note: "`=` at the end", key: `${BOARD_KEY.id}=`, valid: false },
  { id: "upper-case-prefix", note: "`ED25519:`", key: BOARD_KEY.id.replace("ed25519", "ED25519"), valid: false },
  { id: "31-bytes", note: "one byte short", key: keyId(BOARD_KEY.pub.subarray(0, 31)), valid: false },
];

const sigBy = (k: Signer, domain: string, body: Obj) => ({
  signer: k.name, key: k.id, message: domain + oracle(body), sig: signed(k, domain, body).sig as string, valid: true,
});
/** `sig` for M by the board key, invalid unless `over` says otherwise. */
const raw = (sig: Uint8Array | string, over: Obj = {}) => ({
  key: BOARD_KEY.id, message: M.toString("utf8"), sig: typeof sig === "string" ? sig : b64(sig), valid: false, ...over,
});
const signatures = [
  { id: "receipt", note: "section 8.3: receipt 1 of receipts.json `chain`", ...sigBy(BOARD_KEY, RECEIPT, without(good[0]!)) },
  { id: "home-record", note: "section 12.3: homes.json `https`", ...sigBy(BOARD_KEY, HOME_RECORD, recordBody()) },
  { id: "export", note: "section 12.4: a move export's statement; `tables` here is H({})", ...sigBy(BOARD_KEY, EXPORT, exportBody) },
  { id: "frame", note: "section 12.5: frames.json `forward`", ...sigBy(PEER, FRAME, frameBody("forward", forward)) },
  { id: "key-mixed-order", note: "the equation holds without the cofactor, and the key is not small order", ...raw(byMixedKey(0n), { key: keyId(mixed), valid: true }) },
  { id: "key-mixed-order-cofactor-only", note: "the equation holds only when multiplied by the cofactor", ...raw(byMixedKey(1n), { key: keyId(mixed) }) },
  { id: "r-mixed-order-cofactor-only", note: "the same, from R", ...raw(ed.join(ed.encode(ed.add(R0, ed.T8)), r0, BOARD_KEY.s, BOARD_KEY.pub, M)) },
  { id: "r-small-order", note: "R is the identity, and the equation holds", ...raw(ed.join(identity, 0n, BOARD_KEY.s, BOARD_KEY.pub, M)) },
  { id: "r-non-canonical", note: "R is the identity written as p + 1", ...raw(ed.join(ed.bytes32(ed.P + 1n), 0n, BOARD_KEY.s, BOARD_KEY.pub, M)) },
  { id: "key-small-order", note: "the key is the identity, and the equation holds for every message", ...raw(ed.join(ed.encode(R0), r0, 0n, identity, M), { key: keyId(identity) }) },
  { id: "s-not-reduced", note: "S + L in place of S: the equation still holds", ...raw(Buffer.concat([goodSig.subarray(0, 32), ed.bytes32(ed.number(goodSig.subarray(32)) + ed.L)])) },
  { id: "message-changed", note: "one byte more", ...raw(goodSig, { message: `${M} ` }) },
  { id: "another-key", note: "signed by the other board key", ...raw(ed.sign(OTHER_BOARD_KEY, M)) },
  { id: "unused-bits", note: "the last character has an unused bit set", ...raw(unusedBits(b64(goodSig))) },
  { id: "padding", note: "`==` at the end", ...raw(`${b64(goodSig)}==`) },
  { id: "standard-base64", note: "`+` and `/` in place of `-` and `_`", ...raw(dash.sig, { message: dash.message }) },
  { id: "63-bytes", note: "one byte short", ...raw(goodSig.subarray(0, 63)) },
];

// ---------- receipts.json ----------

const G = text(good);
const E = text(envelopes);
const bad = (check: number) => ({ valid: false, check });
const receiptCase = (id: string, note: string, receipts: string[], rest: Obj) => ({
  id, note, key: rest.key ?? BOARD_KEY.id, receipts,
  ...(rest.envelopes && { envelopes: rest.envelopes }),
  valid: rest.valid, ...(rest.check && { check: rest.check }),
});
/** The good chain, with receipt `n` signed again: by `k`, over `message(body)`. */
const resigned = (n: number, k: Signer, message: (body: Obj) => string) => text(change(good, n, (r) => ({ ...r, sig: b64(ed.sign(k, utf8(message(without(r))))) })));
/** Envelope 4 as a client may send it: not canonical bytes. */
const spaced = JSON.stringify(envelopes[3], null, 1);

const receipts = [
  receiptCase("chain", "a message, a card created and claimed, a message with non-ASCII text", G, { valid: true, envelopes: E }),
  receiptCase("empty", "no receipts", [], { valid: true }),
  receiptCase("other-text", "the same receipts and envelopes, in another member order and with spaces and escapes: hashes and signatures are over canonical bytes", good.map(loose), { valid: true, envelopes: envelopes.map(loose) }),
  receiptCase("integer-forms", "`1.0` and `2e0` are the integers 1 and 2", [G[0]!.replace('"seq":1,', '"seq":1.0,'), G[1]!.replace('"seq":2,', '"seq":2e0,'), G[2]!, G[3]!], { valid: true }),

  receiptCase("trusted-key-other", "a sound chain, but the reader trusts another board key", G, { key: OTHER_BOARD_KEY.id, ...bad(1) }),
  receiptCase("receipt-key-other", "receipt 4 names another key, and that key signed it", text(chain((b, n) => { if (n === 4) b.key = OTHER_BOARD_KEY.id; }, (n) => (n === 4 ? OTHER_BOARD_KEY : BOARD_KEY))), bad(1)),
  receiptCase("trusted-key-unusable", "the trusted key is the identity point, which section 8.5 refuses, even with no receipt to check", [], { key: keyId(identity), ...bad(1) }),
  receiptCase("not-an-object", "a receipt that is `null` names no key", ["null"], bad(1)),

  receiptCase("v-2", "receipt 2 has `v` 2", text(chain((b, n) => { if (n === 2) b.v = 2; })), bad(2)),
  receiptCase("board-changes", "receipt 3 names another board", text(chain((b, n) => { if (n === 3) b.board = OTHER_BOARD; })), bad(2)),

  receiptCase("head-missing", "receipt 1 is left out", G.slice(1), bad(3)),
  receiptCase("first-seq-2", "`seq` runs from 2 to 5", text(chain((b) => { b.seq += 1; })), bad(3)),
  receiptCase("first-prev-not-zero", "receipt 1 has a `prev` that is not all zeros", text(chain((b, n) => { if (n === 1) b.prev = H({}); })), bad(3)),

  receiptCase("seq-gap", "`seq` is 1, 2, 4, 5, and every link is sound", text(chain((b, n) => { if (n > 2) b.seq += 1; })), bad(4)),
  receiptCase("seq-repeated", "`seq` is 1, 2, 2, 3, and every link is sound", text(chain((b, n) => { if (n > 2) b.seq -= 1; })), bad(4)),
  receiptCase("receipt-missing", "receipt 3 is left out", [G[0]!, G[1]!, G[3]!], bad(4)),
  receiptCase("receipts-swapped", "receipts 2 and 3 have changed places", [G[0]!, G[2]!, G[1]!, G[3]!], bad(4)),

  receiptCase("prev-wrong", "receipt 3 has the `prev` of receipt 2", text(chain((b, n) => { if (n === 3) b.prev = good[1]!.prev; })), bad(5)),
  receiptCase("prev-over-sig", "receipt 2 links to the hash of receipt 1 with its `sig`", text(chain((b, n) => { if (n === 2) b.prev = H(good[0]); })), bad(5)),
  receiptCase("member-changed", "the `sender` of receipt 2 is changed after signing, so receipt 3 no longer links to it", text(change(good, 2, (r) => ({ ...r, sender: "carol" }))), bad(5)),

  receiptCase("last-changed", "`committed_at` of the last receipt is changed after signing: no later `prev` shows it", text(change(good, 4, (r) => ({ ...r, committed_at: r.committed_at + 1 }))), bad(6)),
  receiptCase("sig-other-key", "receipt 2 names the board key, but another key signed it", resigned(2, OTHER_BOARD_KEY, (b) => RECEIPT + oracle(b)), bad(6)),
  receiptCase("sig-home-domain", "receipt 2 is signed as a home record", resigned(2, BOARD_KEY, (b) => HOME_RECORD + oracle(b)), bad(6)),
  receiptCase("sig-no-domain", "receipt 2 is signed without a domain", resigned(2, BOARD_KEY, oracle), bad(6)),
  receiptCase("sig-of-another-receipt", "receipt 2 has the `sig` of receipt 1", text(change(good, 2, (r) => ({ ...r, sig: good[0]!.sig }))), bad(6)),
  receiptCase("sig-missing", "receipt 2 has no `sig`", text(change(good, 2, without)), bad(6)),

  receiptCase("envelope-changed", "a stored envelope is not the one that was committed", G, { envelopes: text(change(envelopes, 1, (e) => ({ ...e, payload: { text: "bye" } }))), ...bad(7) }),
  receiptCase("envelope-missing", "four receipts, three envelopes", G, { envelopes: E.slice(0, 3), ...bad(7) }),
  receiptCase("envelope-extra", "four receipts, five envelopes", G, { envelopes: [...E, E[0]!], ...bad(7) }),
  receiptCase("envelope-hash-of-text", "receipt 4 has the hash of the envelope's text as it was sent, not of its canonical bytes", text(chain((b, n) => { if (n === 4) b.envelope = `sha256:${sha(spaced)}`; })), { envelopes: [...E.slice(0, 3), spaced], ...bad(7) }),

  receiptCase("lowest-check-first", "receipt 1 has a bad `sig` (check 6) and receipt 4 another key (check 1): check 1 comes first", [oracle({ ...good[0], sig: good[1]!.sig }), G[1]!, G[2]!, oracle({ ...good[3], key: OTHER_BOARD_KEY.id })], bad(1)),
];

// ---------- homes.json ----------

const recordCase = (id: string, note: string, r: Obj | string, reason?: string) => ({
  id, note, key: BOARD_KEY.id, board: BOARD, record: typeof r === "string" ? r : oracle(r),
  valid: reason === undefined, ...(reason !== undefined && { reason }),
});
const { issued_at: _at, ...undated } = recordBody();
const records = [
  recordCase("https", "the record of the home that made the board", record()),
  recordCase("iroh", "a home behind a machine key, after a move at seq 1042", record({ home: `iroh:${HOME.id}`, since: 1043 })),
  recordCase("https-port", "a host with a port", record({ home: home("a.example:8443") })),
  recordCase("https-port-65535", "the highest port", record({ home: home("a.example:65535") })),
  recordCase("https-port-00443", "a port may start with zeros, in at most five digits", record({ home: home("a.example:00443") })),
  recordCase("https-ipv6", "an IPv6 address", record({ home: home("[2001:db8::1]:8443") })),
  recordCase("other-text", "another member order, with spaces and escapes", loose(record())),
  recordCase("key-other", "another key, which signed it", record({ key: OTHER_BOARD_KEY.id }, OTHER_BOARD_KEY), "key is not the trusted board key"),
  recordCase("key-other-signed-by-trusted", "names another key, but the trusted key signed it", record({ key: OTHER_BOARD_KEY.id }), "key is not the trusted board key"),
  recordCase("sig-other-key", "names the trusted key, but another key signed it", record({}, OTHER_BOARD_KEY), "sig"),
  recordCase("sig-receipt-domain", "signed as a receipt", record({}, BOARD_KEY, RECEIPT), "sig"),
  recordCase("since-changed", "`since` is raised after signing", { ...record(), since: 9 }, "sig"),
  recordCase("unknown-member", "a member that section 12.3 does not have, signed", record({ note: "x" }), "members"),
  recordCase("member-missing", "no `issued_at`, signed", signed(BOARD_KEY, HOME_RECORD, undated), "members"),
  recordCase("v-2", "`v` 2, signed", record({ v: 2 }), "v"),
  recordCase("board-other", "a sound record of another board", record({ board: OTHER_BOARD, home: home("a.example", OTHER_BOARD) }), "board"),
  recordCase("home-board-other", "`home` is the address of another board", record({ home: home("a.example", OTHER_BOARD) }), "home"),
  recordCase("home-http", "`http`, not `https`", record({ home: home().replace("https", "http") }), "home"),
  recordCase("home-user", "a user name before the host", record({ home: home("user@a.example") }), "home"),
  recordCase("home-port-65536", "a port over 65535", record({ home: home("a.example:65536") }), "home"),
  recordCase("home-port-0", "ports count from 1", record({ home: home("a.example:0") }), "home"),
  recordCase("home-port-000443", "a port of six digits", record({ home: home("a.example:000443") }), "home"),
  recordCase("home-port-empty", "a colon and no port", record({ home: home("a.example:") }), "home"),
  recordCase("home-ipv6-bare", "an IPv6 address without brackets", record({ home: home("2001:db8::1") }), "home"),
  recordCase("home-path", "more path after the board ID", record({ home: `${home()}/mcp` }), "home"),
  recordCase("home-iroh-unused-bits", "the last character of the machine key has an unused bit set", record({ home: `iroh:${unusedBits(HOME.id)}` }), "home"),
  recordCase("since-0", "`since` counts from 1", record({ since: 0 }), "since"),
  recordCase("since-fraction", "`since` is 1.5", record({ since: 1.5 }), "since"),
  recordCase("issued-at-text", "`issued_at` is a string", record({ issued_at: String(T0) }), "issued_at"),
  recordCase("issued-at-negative", "`issued_at` before 1970", record({ issued_at: -1 }), "issued_at"),
  recordCase("duplicate-name", "`since` twice", oracle(record()).replace('"since":1,', '"since":1,"since":1,'), "not plain JSON"),
  recordCase("since-2-to-the-53", "`since` is 2^53, over the range of section 3.1, signed", record({ since: 2 ** 53 }), "not plain JSON"),
  recordCase("not-an-object", "an array", "[]", "not an object"),
];

const first = oracle(record());
const at5 = oracle(record({ home: home("b.example"), since: 5 }));
const rival = oracle(record({ home: home("c.example"), since: 5 }));
const at9 = oracle(record({ home: home("d.example"), since: 9 }));
const choice = (id: string, note: string, list: string[], outcome: "home" | "none" | "fork", host?: string) => ({
  id, note, key: BOARD_KEY.id, board: BOARD, records: list,
  choice: outcome, ...(host !== undefined && { home: home(host) }),
});
const choices = [
  choice("highest-since", "", [first, at5], "home", "b.example"),
  choice("order", "the order of the records does not matter", [at5, first], "home", "b.example"),
  choice("issued-earlier", "the highest `since` wins, also when that record was issued first", [first, oracle(record({ home: home("b.example"), since: 5, issued_at: T0 - 1 }))], "home", "b.example"),
  choice("same-record-twice", "", [at5, at5], "home", "b.example"),
  choice("issued-again", "the same home and `since`, made at another time, is no fork", [at5, oracle(record({ home: home("b.example"), since: 5, issued_at: T0 + 1 }))], "home", "b.example"),
  choice("forged-higher", "a higher `since` signed by another key is skipped", [first, oracle(record({ home: home("x.example"), since: 99 }, OTHER_BOARD_KEY))], "home", "a.example"),
  choice("other-board-higher", "a higher `since` whose `home` is the address of another board is skipped", [first, oracle(record({ home: home("x.example", OTHER_BOARD), since: 99 }))], "home", "a.example"),
  choice("fork", "two homes with one `since`: route to neither", [first, at5, rival], "fork"),
  choice("fork-settled", "a later record settles the fork", [at5, rival, at9], "home", "d.example"),
  choice("none", "no record verifies", [oracle(record({}, OTHER_BOARD_KEY)), "{}"], "none"),
];

// ---------- frames.json ----------

const query = (tool: string, args: Obj = {}) => ({ agent: "alice", tool, args });
const wake = { v: 1, board: BOARD, recipient: "bob", epoch: "01JF3Q2Z8X0000000000000001", dseq: 1, seq: 1, kind: "message" };
type FrameOptions = { over?: Obj; by?: Signer; domain?: string; after?: (f: Obj) => Obj; text?: (f: Obj) => string; connection?: string; seen?: Obj[]; sent?: Obj };
/** One frame to HOME from PEER. `over` is signed, `after` is not. */
function frameCase(id: string, note: string, type: string, body: Obj, check?: number, o: FrameOptions = {}) {
  const by = o.by ?? PEER;
  const f = signed(by, o.domain ?? FRAME, frameBody(type, body, { from: by.id, ...o.over }));
  return {
    id, note,
    frame: (o.text ?? oracle)(o.after ? o.after(f) : f),
    me: HOME.id, connection: o.connection ?? by.id, now: T0,
    ...(o.seen && { seen: o.seen }), ...(o.sent && { sent: o.sent }),
    valid: check === undefined, ...(check !== undefined && { check }),
  };
}
/** The forward that a `result` answers, and the query for `tool` that an `answer` answers. */
const sentForward = { type: "forward", to: PEER.id, id: RE, board: BOARD, board_key: BOARD_KEY.id };
const asked = (tool: string) => ({ ...sentForward, type: "query", tool });
const moved = { error: "moved", message: "the board has moved", details: { home: home("b.example") } };
/** `n` nested arrays. */
const deep = (n: number) => { let v: unknown = 1; for (let i = 0; i < n; i++) v = [v]; return v; };
/** An `inbox` answer whose item holds an envelope nested to `depth`. */
function deepAnswer(depth: number): Obj {
  const envelope = { ...envelopes[0]!, payload: { deep: deep(depth - 2) } };
  const receipt = signed(BOARD_KEY, RECEIPT, { ...without(good[0]!), envelope: H(envelope) });
  return { re: RE, result: { items: [{ dseq: 1, envelope, receipt }], cursor: 0, epoch: wake.epoch } };
}

const frames = [
  frameCase("forward", "alice's machine forwards her message", "forward", forward),
  frameCase("result-receipt", "the receipt for a forward this machine sent: receipt 4 of receipts.json `chain`, so neither `seq` nor `prev` is that of a first receipt", "result", { re: RE, receipt: good[3]! }, undefined, { sent: sentForward }),
  frameCase("result-error", "a refusal needs no signature of the board", "result", { re: RE, error: moved }, undefined, { sent: sentForward }),
  frameCase("query-inbox", "", "query", query("inbox", { limit: 10 })),
  frameCase("query-later-tool", "a tool that this version does not have: not dropped, answered with `bad_request`", "query", query("board_stats")),
  frameCase("query-home", "names no agent", "query", { tool: "home" }),
  frameCase("answer-ready", "", "answer", { re: RE, result: { cards: [{ id: "C1", generation: 1, title: "Write the tables", owner: "alice" }] } }, undefined, { sent: asked("ready") }),
  frameCase("answer-home", "homes.json `https`", "answer", { re: RE, result: record() }, undefined, { sent: asked("home") }),
  frameCase("answer-depth-37", "an envelope nested to its own limit of 32, in an inbox item: the frame is nested to 37", "answer", deepAnswer(32), undefined, { sent: asked("inbox") }),
  frameCase("event", "", "event", wake),
  frameCase("other-text", "another member order, with spaces and escapes", "forward", forward, undefined, { text: loose }),
  frameCase("300-seconds-old", "`id` is dated exactly 300 seconds back", "forward", forward, undefined, { over: { id: ulid(T0 - 300_000, 1) } }),
  frameCase("seen-from-another", "another machine has used this `id`: only the pair counts", "forward", forward, undefined, { seen: [{ from: THIRD.id, id: ID }] }),

  frameCase("duplicate-name", "the envelope has `v` twice", "forward", forward, 1, { text: (f) => oracle(f).replace('"v":1}', '"v":1,"v":1}') }),
  frameCase("depth-38", "one level too deep", "answer", deepAnswer(33), 1, { sent: asked("inbox") }),
  frameCase("unknown-member", "a member that a frame does not have, signed", "forward", forward, 1, { over: { note: "x" } }),
  frameCase("unknown-body-member", "a member that a forward's `body` does not have", "forward", { ...forward, note: "x" }, 1),
  frameCase("v-2", "", "forward", forward, 1, { over: { v: 2 } }),
  frameCase("unknown-type", "", "gossip", {}, 1),
  frameCase("id-lower-case", "a ULID is upper case", "forward", forward, 1, { over: { id: ID.toLowerCase() } }),
  frameCase("envelope-text", "`envelope` is a string", "forward", { agent: "alice", envelope: oracle(envelopes[0]) }, 1),
  frameCase("query-of-a-write", "`send` writes an envelope, so it crosses as a forward", "query", query("send"), 1),
  frameCase("query-nested-args", "an argument that is an object", "query", query("inbox", { limit: { max: 1 } }), 1),
  frameCase("query-args-array", "`args` is an array", "query", { agent: "alice", tool: "inbox", args: [] }, 1),
  frameCase("query-tool-upper-case", "not the name of a tool of any version", "query", query("Board_Stats"), 1),
  frameCase("query-home-agent", "a `home` query names no agent", "query", query("home"), 1),
  frameCase("event-unknown-member", "a member that a wake event does not have", "event", { ...wake, note: "x" }, 1),
  frameCase("result-receipt-and-error", "a result carries one of them", "result", { re: RE, receipt: good[0]!, error: moved }, 1, { sent: sentForward }),
  frameCase("error-unknown-code", "a code that section 10 does not have", "result", { re: RE, error: { ...moved, error: "teapot" } }, 1, { sent: sentForward }),

  frameCase("other-connection", "signed by the peer, but it came from the third machine", "forward", forward, 2, { connection: THIRD.id }),
  frameCase("to-another", "meant for the third machine", "forward", forward, 3, { over: { to: THIRD.id } }),

  frameCase("body-changed", "`agent` is changed after signing", "forward", forward, 4, { after: (f) => ({ ...f, body: { ...f.body, agent: "mallory" } }) }),
  frameCase("sig-other-key", "names the peer, but the third machine signed it", "forward", forward, 4, { by: THIRD, over: { from: PEER.id }, connection: PEER.id }),
  frameCase("sig-receipt-domain", "signed as a receipt", "forward", forward, 4, { domain: RECEIPT }),

  frameCase("too-old", "`id` is dated 300.001 seconds back", "forward", forward, 5, { over: { id: ulid(T0 - 300_001, 1) } }),
  frameCase("too-new", "`id` is dated 300.001 seconds ahead", "forward", forward, 5, { over: { id: ulid(T0 + 300_001, 1) } }),
  frameCase("replayed", "this machine took the same frame before", "forward", forward, 6, { seen: [{ from: PEER.id, id: ID }] }),

  frameCase("envelope-board-other", "the envelope is for another board", "forward", { ...forward, envelope: { ...envelopes[0], board: OTHER_BOARD } }, 7),
  frameCase("envelope-board-missing", "the envelope names no board", "forward", { ...forward, envelope: {} }, 7),

  frameCase("result-re-other", "`re` names no forward that waits", "result", { re: ulid(T0, 9), receipt: good[0]! }, 8, { sent: sentForward }),
  frameCase("result-from-another", "the third machine answers a forward sent to the peer", "result", { re: RE, receipt: good[0]! }, 8, { by: THIRD, sent: sentForward }),
  frameCase("result-board-other", "`board` is not the board of the forward", "result", { re: RE, error: moved }, 8, { over: { board: OTHER_BOARD }, sent: sentForward }),
  frameCase("answer-re-other", "`re` names no query that waits", "answer", { re: ulid(T0, 9), result: record() }, 8, { sent: asked("home") }),
  frameCase("answer-from-another", "the third machine answers a query sent to the peer", "answer", { re: RE, result: record() }, 8, { by: THIRD, sent: asked("home") }),
  frameCase("answer-board-other", "`board` is not the board of the query", "answer", { re: RE, error: moved }, 8, { over: { board: OTHER_BOARD }, sent: asked("home") }),
  frameCase("answer-to-a-forward", "a forward is answered with a `result`, not with an `answer`", "answer", { re: RE, error: moved }, 8, { sent: sentForward }),
  frameCase("receipt-other-key", "a receipt of a board key this machine does not trust", "result", { re: RE, receipt: signed(OTHER_BOARD_KEY, RECEIPT, { ...without(good[0]!), key: OTHER_BOARD_KEY.id }) }, 8, { sent: sentForward }),
  frameCase("receipt-changed", "`seq` of the receipt is changed after the board signed it", "result", { re: RE, receipt: { ...good[0], seq: 2 } }, 8, { sent: sentForward }),
  frameCase("answer-home-forged", "a home record that another key signed", "answer", { re: RE, result: record({}, OTHER_BOARD_KEY) }, 8, { sent: asked("home") }),
  frameCase("answer-of-another-tool", "`ready` was asked, and this is what `ack` returns", "answer", { re: RE, result: { cursor: 1, epoch: wake.epoch } }, 8, { sent: asked("ready") }),

  frameCase("event-board-other", "the event is for another board", "event", { ...wake, board: OTHER_BOARD }, 9),
];

export const files: Record<string, { vectors: unknown[] } & Obj> = {
  "signatures.json": {
    description: "Strict Ed25519 (spec/v1.md section 8.5). `keys`: whether a key_id may be used as a key at all. `vectors`: whether `sig` is a signature of `message` (UTF-8) by `key`. Where `signer` is given, signing `message` with that test key MUST give exactly `sig`. The seed of a test key is SHA-256 of its `label`: they are public, never use one.",
    signers, keys, vectors: signatures,
  },
  "receipts.json": {
    description: "Receipt chains (spec/v1.md section 8.5). Verify `receipts` (JSON texts) against the trusted `key`, and against `envelopes` (the stored envelopes, in the same order) where they are given. `check` is the first check of section 8.5 that fails.",
    vectors: receipts,
  },
  "homes.json": {
    description: "Home records (spec/v1.md section 12.3). `vectors`: verify `record` (a JSON text) for the board `board` with the trusted `key`; `reason` is for tests and logs. `choices`: pick the home from `records`; `choice` is `home` (then `home` names it), `none` or `fork`.",
    vectors: records, choices,
  },
  "frames.json": {
    description: "Federation frames (spec/v1.md section 12.5). The machine `me` gets `frame` (a JSON text) over a connection from `connection` when its clock says `now`. `seen`: the (from, id) pairs it took in the last 600 seconds, none when absent. `sent`: the one request it still waits on, with the trusted key of its board. `check` is the check of section 12.5 that fails: the frame is dropped.",
    vectors: frames,
  },
};
