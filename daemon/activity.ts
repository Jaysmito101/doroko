import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ACTIVITY, type ActivityEvent, type ActivityRow } from "../shared/activity.ts";
import type { ClientProof } from "../shared/account.ts";
import { writeAtomic } from "./atomicfile.ts";
import { configDir } from "./paths.ts";

/**
 * This device's own record of what matters for its security: who connected, who was refused, what changed. It stays here; the account's
 * trusted browsers read it over their direct channel, and nothing can clear it from there. Never put secrets, prompts or file contents in it.
 */
const KEEP = 1000;
/** Refusals can be provoked by anyone who gets this far: they must not push the rest out. */
const KEEP_REFUSED = 200;
const file = () => join(configDir(), "activity.jsonl");
const refusal = (e: string) => e.endsWith("_refused") || e === "update_signature_failed";
const clean = (s: string, max: number) => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);

type Saved = ActivityRow & { who?: string };
function read(): Saved[] {
  let text = "";
  try { text = readFileSync(file(), "utf8"); } catch { return []; }
  return text.split("\n").flatMap((line) => {
    try { const r = JSON.parse(line) as Saved; return Number.isSafeInteger(r.ts) && Object.hasOwn(ACTIVITY, r.event) && typeof r.detail === "string" ? [r] : []; } catch { return []; } // a torn last line
  });
}
function trimmed(rows: Saved[]): Saved[] {
  let refused = 0, kept = 0;
  return rows.toReversed().filter((r) => (!refusal(r.event) || ++refused <= KEEP_REFUSED) && ++kept <= KEEP).reverse();
}

/** `who` and `quietMs`: the same event about the same one is written once in that time. Must never break what it describes. */
export function note(event: ActivityEvent, detail = "", opts: { who?: string; quietMs?: number } = {}) {
  try {
    const rows = read(), now = Date.now(), who = opts.who?.slice(0, 80);
    if (opts.quietMs && rows.some((r) => r.event === event && r.who === who && now - r.ts < opts.quietMs! && r.ts <= now)) return;
    const row: Saved = { ts: now, event, detail: clean(detail, 200), ...(who ? { who } : {}) };
    const dir = configDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (rows.length >= KEEP + 100 || (refusal(event) && rows.filter((r) => refusal(r.event)).length >= KEEP_REFUSED + 50)) writeAtomic(file(), trimmed([...rows, row]).map((r) => JSON.stringify(r) + "\n").join(""));
    else appendFileSync(file(), JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch { /* a full disk must not refuse a connection */ }
}

/** The newest first. */
export const recent = (limit: number): ActivityRow[] => trimmed(read()).slice(-limit).reverse().map(({ ts, event, detail }) => ({ ts, event, detail }));
/** For tests. */
export const _clear = () => rmSync(file(), { force: true });

const DAY = 86400_000, REFUSED_QUIET = 10 * 60_000;
const labelOf = (proof: unknown) => String((proof as ClientProof).cred.label), keyOf = (proof: unknown) => String((proof as ClientProof).cred.pk);
/** `proof`: what the browser just proved itself with (daemon/account.ts requireClient). */
export const browserIn = (proof: unknown) => note("browser_connected", labelOf(proof), { who: keyOf(proof), quietMs: DAY });
export const sessionIn = (what: string, proof: unknown) => note("session_opened", `${what} from ${labelOf(proof)}`, { who: `${what}:${keyOf(proof)}`, quietMs: 3600_000 });
export const browserRefused = () => note("browser_refused", "A browser this account does not trust tried to connect", { quietMs: REFUSED_QUIET });
export const deviceIn = (idpk: string, name: string) => note("device_connected", name, { who: idpk, quietMs: DAY });
export const deviceRefused = (name: string, why: string) => note("device_refused", `${name}: ${why}`, { who: why, quietMs: REFUSED_QUIET });
export const deviceKeyChanged = (name: string, idpk: string) => note("device_key_changed", `${name}: its key changed, and the new one is authorized for this account (as after a reinstall)`, { who: idpk, quietMs: DAY });
