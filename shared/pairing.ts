import { p256 } from "@cipherman/pake-js/spake2plus";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { normalizePairCode } from "./account.ts";

export const validPairCode = (code: string) => /^\d{6}$/.test(normalizePairCode(code));
export function newPairCode() {
  const n = new Uint32Array(1);
  do { crypto.getRandomValues(n); } while (n[0]! >= 4294000000);
  return String(n[0]! % 1000000).padStart(6, "0");
}

export const deviceContext = (acct: string, dev: string, pk: string) => JSON.stringify(["doroko-device-v2", acct, dev, pk]);
export const browserContext = (acct: string, id: string, pk: string, pqpk: string, box: { mlkem: string; x25519: string }, label: string) =>
  JSON.stringify(["doroko-browser-v3", acct, id, pk, pqpk, box.mlkem, box.x25519, label]);

function setup(code: string, binding: string) {
  if (!validPairCode(code)) throw new Error("Enter the six-digit pairing code.");
  const context = utf8ToBytes(binding);
  const { w0, w1 } = p256.deriveScalars(pbkdf2(sha256, utf8ToBytes(normalizePairCode(code)), context, { c: 10000, dkLen: 80 }));
  return { w0, w1, context, idProver: utf8ToBytes("approver"), idVerifier: utf8ToBytes("requester") };
}

// Only the approver needs proof of the code. The requester's proof of account ownership
// is the root signature on the credential. Never send a second response for a code.
export function respondPair(code: string, binding: string, challenge: string) {
  if (!/^04[0-9a-f]{128}$/.test(challenge)) throw new Error("Invalid pairing challenge.");
  const params = setup(code, binding), shareP = hexToBytes(challenge);
  const response = p256.serverRespond({ w0: params.w0, L: p256.registerVerifier(params.w1), shareP });
  const keys = p256.deriveKeys({ ...params, shareP, ...response });
  return bytesToHex(response.shareV) + bytesToHex(keys.confirmV);
}

export function startPair(code: string, binding: string) {
  const params = setup(code, binding);
  const { x, shareP } = p256.clientStart(params.w0);
  return {
    challenge: bytesToHex(shareP),
    verify(proof: unknown) {
      if (typeof proof !== "string" || !/^04[0-9a-f]{192}$/.test(proof)) return false;
      const shareV = hexToBytes(proof.slice(0, 130));
      try {
        const points = p256.clientFinish({ ...params, x, shareV });
        const keys = p256.deriveKeys({ ...params, shareP, shareV, ...points });
        return p256.verifyConfirmation(keys.confirmV, hexToBytes(proof.slice(130)));
      } catch { return false; }
    },
  };
}
