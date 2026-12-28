import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { newDeviceCode, RECOVERY_MINUTES, recoverPurpose, recoveryFile, sealHandover, type RecoveryCopy } from "../shared/recovery.ts";
import { NOT_AUTHORIZED, state } from "./account.ts";
import * as activity from "./activity.ts";
import { loadConfig } from "./config.ts";
import { fingerprint } from "../shared/fingerprint.ts";
import { identity, replica } from "./peerruntime.ts";
import { challenge, deviceProof } from "./serverauth.ts";
import { BROWSER_TTL_S, turnServers } from "./turn.ts";

/**
 * `doroko account recover`: getting the account back into a browser when no trusted one is left. The copy this device keeps
 * (shared/recovery.ts) opens only with the owner's recovery code, which is typed in that browser and never here.
 */
function copyHere(): RecoveryCopy {
  if (!state()) throw new Error(NOT_AUTHORIZED);
  const copy = replica().snapshot().recovery;
  if (!copy) throw new Error("this device has no recovery copy yet. Run this on another device of yours, or open Doroko in a trusted browser while this device is online: it gets one then");
  return copy;
}
export const hasCopy = () => { try { return !!copyHere(); } catch { return false; } };

export async function recoverToBrowser(log: (s: string) => void) {
  const copy = copyHere(), s = state()!, cfg = loadConfig(), code = newDeviceCode();
  const { id, sealed } = await sealHandover(code, { copy, ...(s.revoked ? { revoked: s.revoked } : {}), ice: turnServers(replica().turn(), BROWSER_TTL_S) });
  const nonce = await challenge(cfg.server);
  const res = await fetch(`${cfg.server}/api/device/recovery`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, sealed, nonce, device: deviceProof(cfg, recoverPurpose(id, sealed), nonce, identity(), s.cred) }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => null) as { error?: string } | null)?.error || `the server refused (HTTP ${res.status})`);
  activity.note("recovery_started");
  log(`Open this in the browser that should get your account back:\n\n     ${cfg.server}/#recover\n\nand enter this code there:\n\n     ${code}\n\nIt works once, within ${RECOVERY_MINUTES} minutes. The browser then asks for your recovery code. Never type that one on a device.`);
}

export function recoverToFile(path?: string): string {
  const copy = copyHere(), to = resolve(path ?? `doroko-recovery-${fingerprint(copy.acct).slice(0, 4)}.json`);
  try { writeFileSync(to, recoveryFile(copy), { mode: 0o600, flag: "wx" }); }
  catch (e) { throw (e as NodeJS.ErrnoException).code === "EEXIST" ? new Error(`${to} is already there: name another file`) : e; }
  activity.note("recovery_saved");
  return to;
}
