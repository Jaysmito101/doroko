import { readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { nostrBoard } from "../shared/board.ts";
import { PUBLIC_RELAYS, relayList, relayName } from "../shared/meet.ts";
import { Meeting, type Reply } from "../shared/meeting.ts";
import { newDeviceCode } from "../shared/recovery.ts";
import { SETUP_HELLO, SETUP_LABEL, SETUP_MINUTES, setupKeys, siteUrl, type SetupDevice, type SetupHello } from "../shared/setup.ts";
import * as account from "./account.ts";
import { writeAtomic } from "./atomicfile.ts";
import { codec } from "./codec.ts";
import { loadConfig, saveConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";

/**
 * `doroko setup` and the daemon beside it, through a private file: the command makes the one-time code and writes down what comes from it,
 * the daemon waits for the owner's browser on the relays (shared/setup.ts). It passes nothing on but the setup of an encrypted channel, on
 * which a device without an account takes nothing but being authorized (daemon/rpc.ts), and stops when that is done or the time is up.
 */
type Waiting = { v: 1; secret: string; relays: string[]; until: number };
const file = () => join(configDir(), "setup.json");
export function waiting(now = Date.now()): Waiting | null {
  try {
    const w = JSON.parse(readFileSync(file(), "utf8")) as Waiting, relays = relayList(w.relays);
    return w.v === 1 && /^[0-9a-f]{64}$/.test(w.secret) && relays?.length && w.until > now && w.until < now + SETUP_MINUTES * 60_000 + 1000 ? { ...w, relays } : null;
  } catch { return null; }
}
export const clear = () => rmSync(file(), { force: true });

/** The command: the code to enter in the browser. Any earlier one stops working. */
export async function begin(acct: string, relays: string[] = []): Promise<{ code: string; relays: string[] }> {
  const all = relayList([...new Set([...(relays.length ? relays : PUBLIC_RELAYS)])]);
  if (!all?.length) throw new Error("enter relays like wss://relay.example.com, at most six");
  const code = newDeviceCode(true), { meet, pairing } = await setupKeys(code);
  account.issuePairCode(acct, pairing);
  writeAtomic(file(), JSON.stringify({ v: 1, secret: meet, relays: all, until: Date.now() + SETUP_MINUTES * 60_000 } satisfies Waiting));
  return { code, relays: all };
}

const deviceName = () => (hostname().slice(0, 64) || "device").replace(/[\x00-\x1f\x7f|]/g, " ");
const LINGER_MS = 15_000;
/** What the device answers somebody who knows the code. */
export async function answer(logger: Logger, method: string, params: unknown): Promise<Reply> {
  if (method === SETUP_HELLO) {
    const cfg = loadConfig(), p = params as SetupHello | null, app = siteUrl(p?.app), releases = siteUrl(p?.releases);
    if (!cfg.server && !account.pinned() && (app || releases)) saveConfig({ ...cfg, ...(app ? { app } : {}), ...(releases ? { releases } : {}) });
    return { ok: true, result: { id: cfg.deviceId, name: deviceName() } satisfies SetupDevice };
  }
  if (method !== "e2e.open" && method !== "e2e.rpc") return { ok: false, error: "invalid request" };
  return (await import("./rpc.ts")).handleRpc(logger, method, params);
}

/** The daemon: wait where a command said, for as long as it is good. */
export function watch(logger: Logger, everyMs = 1000) {
  let on: { secret: string; meeting: Meeting } | undefined, doneAt = 0;
  const look = () => {
    const w = waiting();
    if (w && account.pinned()) doneAt ||= Date.now();
    const now = w && !(doneAt && Date.now() - doneAt > LINGER_MS) ? w : null; // the browser may still ask for an answer that got lost
    if ((now?.secret ?? "") === (on?.secret ?? "")) return;
    on?.meeting.close(); on = undefined;
    if (!now) { clear(); doneAt = 0; return; }
    logger.info(`waiting to be added by a browser, through ${now.relays.map(relayName).join(", ")}`);
    on = { secret: now.secret, meeting: new Meeting({ secret: now.secret, boards: now.relays.map((u) => nostrBoard(u)), codec, self: SETUP_LABEL, answer: (m, p) => answer(logger, m, p) }) };
  };
  look();
  const t = setInterval(look, everyMs);
  t.unref?.();
  return () => { clearInterval(t); on?.meeting.close(); };
}
