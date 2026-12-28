// The fixture's token check for JWTs: jwtTokens with a revocation list, as a
// deployment has it. Its three issuers share one key and differ in how their
// list does. The test signs the tokens.

import { jwtTokens } from "../../../standalone/src/tokens";

/** A fixed, test-only key that signs JWTs. */
export const JWT_KEY = {
  kty: "OKP",
  crv: "Ed25519",
  x: "1J25FQU1Bjzdmzgq6NBcMLRUeYs82SAB0Dww7Matfgk",
  d: "N58FwxD7hUccGB3PbPcFKYv58Q9-2DWhlGQu2uwf1MQ",
};

/** Has a list, which refuses every JWT of bob. */
export const LISTED = "https://listed.test";
/** Its list cannot be read. */
export const DOWN = "https://down.test";
/** Its list never comes. */
export const HANGS = "https://hangs.test";

const { d: _, ...publicKey } = JWT_KEY;
const jwks = { keys: [{ ...publicKey, alg: "EdDSA" }] };
const checks = [
  jwtTokens({ issuer: LISTED, jwks, revocations: async () => [{ agent: "bob", issued_before: 253_402_300_799_999 }] }),
  jwtTokens({
    issuer: DOWN,
    jwks,
    revocations: async () => {
      throw new Error("the list's store is down");
    },
  }),
  jwtTokens({ issuer: HANGS, jwks, revocations: () => new Promise(() => {}) }),
];

/** Each check takes only its own issuer's tokens. */
export const checkJwt: (typeof checks)[number] = async (token, resource) => {
  for (const check of checks) {
    const verified = await check(token, resource);
    if (verified !== undefined) return verified;
  }
  return undefined;
};
