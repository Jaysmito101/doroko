import { normalizePairCode } from "../shared/account.ts";

/** Whether this can be a pairing code. On its own here, so that showing the field does not fetch the pairing itself (shared/pairing.ts). */
export const validPairCode = (code: string) => /^\d{6}$/.test(normalizePairCode(code));
