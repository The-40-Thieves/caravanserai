// The host signer of the fixture's signed boards, also for a Bun home that
// moves a board to or from them (cross-host.test.ts).

import { createPrivateKey, sign } from "node:crypto";
import type { Signer } from "@caravanserai/core";

/** A fixed, test-only board key, held by the "host" rather than the board object. */
const TEST_KEY = {
  kty: "OKP",
  crv: "Ed25519",
  x: "AOlcmcFTFRr5Dvz-x5EJLC46aqNloNVfdj4z_NMwsSY",
  d: "i4dJGxWx8qTEmVREgnn37UFa8_JidkZK9Db6MzvlfUQ",
};
const signingKey = createPrivateKey({ key: TEST_KEY, format: "jwk" });

export const hostSigner = (): Signer => ({
  keyId: `ed25519:${TEST_KEY.x}`,
  sign: (message) => new Uint8Array(sign(null, message, signingKey)),
});
