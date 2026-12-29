import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { nostrBoard } from "../shared/board.ts";
import { meets, PUBLIC_RELAYS, relayName } from "../shared/meet.ts";
import { Meeting } from "../shared/meeting.ts";
import { handoverKeys, newDeviceCode, RECOVERY_LABEL, RECOVERY_METHOD, RECOVERY_MINUTES, recoverPurpose, recoveryFile, sealHandover, type RecoveryCopy } from "../shared/recovery.ts";
import { NOT_AUTHORIZED, state } from "./account.ts";
import * as activity from "./activity.ts";
import { appUrl, loadConfig, NO_SERVER, serverOf } from "./config.ts";
import { fingerprint } from "../shared/fingerprint.ts";
import { identity, meetSettings, replica } from "./peerruntime.ts";
import { newest } from "./replica.ts";
import { codec } from "./codec.ts";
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

/** The public relays a new browser will look on (it knows no others): those of them the owner uses, or all when they said so (`--relays`). */
export function recoveryRelays(all: boolean): string[] {
  const m = meetSettings(), own = meets(m) ? m.relays : [];
  if (all || !loadConfig().server) return [...new Set([...own, ...PUBLIC_RELAYS])]; // the web app may have come with others (scripts/build-web.ts)
  return meets(m) ? PUBLIC_RELAYS.filter((u) => m.relays.includes(u)) : [];
}
async function leaveAtServer(id: string, sealed: string) {
  const cfg = loadConfig(), server = serverOf(cfg), nonce = await challenge(server);
  const res = await fetch(`${server}/api/device/recovery`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, sealed, nonce, device: deviceProof({ server, deviceId: cfg.deviceId }, recoverPurpose(id, sealed), nonce, identity(), state()!.cred) }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => null) as { error?: string } | null)?.error || `the server refused (HTTP ${res.status})`);
}
const LINGER_MS = 15_000;
/** Resolves when the browser has it, or the time is up; at once when only the server passes it on. */
export async function recoverToBrowser(log: (s: string) => void, relays = false, boards = recoveryRelays(relays).map((url) => nostrBoard(url)), lingerMs = LINGER_MS) {
  const copy = copyHere(), s = state()!, code = newDeviceCode(boards.length > 0), { id, meet } = await handoverKeys(code);
  const m = meetSettings(), cfg = loadConfig();
  const devices = newest(replica().snapshot().members).slice(0, 100).map((c) => ({ id: c.dev!, name: c.label, pk: c.pk }));
  const what = { copy, ...(s.revoked ? { revoked: s.revoked } : {}), ...(m ? { meet: m } : {}), devices };
  let meeting: Meeting | undefined, taken: () => void = () => {};
  const answered = new Promise<void>((done) => { taken = done; });
  if (meet && boards.length) {
    const { sealed } = await sealHandover(code, what); // without the TURN logins: relays are public
    let given: string | undefined;
    meeting = new Meeting({ secret: meet, boards, codec, self: RECOVERY_LABEL, answer: async (method, params) => {
      const by = (params as { by?: unknown } | null)?.by;
      if (method !== RECOVERY_METHOD || typeof by !== "string" || (given ??= by) !== by) return { ok: false, error: "that code was used already: run doroko account recover again" };
      taken();
      return { ok: true, result: { sealed } };
    } });
  }
  try {
    const { sealed } = await sealHandover(code, { ...what, ice: await turnServers(replica().turn(), BROWSER_TTL_S) });
    const refused = !cfg.server ? NO_SERVER : await leaveAtServer(id, sealed).then(() => "", (e: Error) => e.message);
    if (refused && !meeting) throw new Error(`${refused}\nIf this device cannot reach the server, public relays can pass it on instead: doroko account recover --relays`);
    activity.note("recovery_started");
    log(`Open this in the browser that should get your account back:\n\n     ${appUrl(cfg)}#recover\n\nand enter this code there:\n\n     ${code}\n\nIt works once, within ${RECOVERY_MINUTES} minutes. The browser then asks for your recovery code. Never type that one on a device.`);
    if (!meeting) return;
    log(`${!cfg.server ? "This device uses no server" : refused ? "The server could not be used" : "The server has it too"}. Keep this running: it hands the copy over through ${boards.map((b) => relayName(b.url)).join(", ")}. Ctrl+C stops that.`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const got = await Promise.race([answered.then(() => true), new Promise<false>((done) => { timer = setTimeout(() => done(false), RECOVERY_MINUTES * 60_000); })]);
    clearTimeout(timer);
    if (got) { log("A browser took it. Finish there."); await new Promise((r) => setTimeout(r, lingerMs)); } // it may ask again, should the answer get lost
    else log("Nobody took it through the relays in time.");
  } finally { meeting?.close(); }
}

export function recoverToFile(path?: string): string {
  const copy = copyHere(), to = resolve(path ?? `doroko-recovery-${fingerprint(copy.acct).slice(0, 4)}.json`);
  try { writeFileSync(to, recoveryFile(copy), { mode: 0o600, flag: "wx" }); }
  catch (e) { throw (e as NodeJS.ErrnoException).code === "EEXIST" ? new Error(`${to} is already there: name another file`) : e; }
  activity.note("recovery_saved");
  return to;
}
