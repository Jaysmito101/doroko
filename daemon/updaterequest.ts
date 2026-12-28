import { readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { validateSignedReleaseShape, type SignedRelease } from "../shared/release.ts";
import { isCliRequest } from "../shared/updateapproval.ts";
import { requireUpdateApproval } from "./account.ts";
import { writeAtomic } from "./atomicfile.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";

/**
 * `doroko update` in a terminal and the daemon running beside it, through two private files: the command writes what it wants to install,
 * the daemon shows that to the owner's browsers, and writes down the approval one of them signs. The server has no part in it. The command
 * renews its request while it waits, so one that was cancelled is gone within seconds. The approval names the request, so it is good for
 * that one command; both sides check its signature.
 */
type Asked = { id: string; at: number; signed: SignedRelease };
const FRESH_MS = 10_000;
const asked = () => join(configDir(), "update-request.json"), answered = () => join(configDir(), "update-approval.json");
const read = (file: string): any => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

export function waiting(now = Date.now()): Asked | null {
  const r = read(asked());
  return r && isCliRequest(r.id) && Number.isSafeInteger(r.at) && Math.abs(now - r.at) < FRESH_MS && validateSignedReleaseShape(r.signed) ? r : null;
}

// ---- the command ----
export function ask(id: string, signed: SignedRelease) {
  const other = waiting();
  if (other && other.id !== id) throw new Error("another doroko update is waiting for approval. If you cancelled it, try again in 10 seconds.");
  writeAtomic(asked(), JSON.stringify({ id, at: Date.now(), signed } satisfies Asked));
}
export function answer(id: string): unknown { const r = read(answered()); return r?.id === id ? r.approval : undefined; }
export function clear(id: string) {
  if (read(asked())?.id === id) rmSync(asked(), { force: true });
  if (read(answered())?.id === id) rmSync(answered(), { force: true });
}

// ---- the daemon ----
/** A browser approved the waiting command. Throws the reason when this does not cover it. */
export function approve(id: string, approval: unknown) {
  const r = waiting();
  if (r?.id !== id) throw new Error("that command is no longer waiting. Run doroko update on the device again.");
  requireUpdateApproval(approval, r.signed, id);
  writeAtomic(answered(), JSON.stringify({ id, approval }));
}

/** Tells the owner when a command starts to wait, and open pages when that changes. */
export function watch(logger: Logger) {
  let shown = "", told = 0;
  setInterval(() => {
    const r = waiting(), id = r?.id ?? "";
    if (id === shown) return;
    shown = id;
    void import("./rtcrpc.ts").then((m) => m.updateRequestChanged()).catch(() => {});
    if (!r) return;
    const version = r.signed.manifest.version;
    logger.info(`doroko update asks for approval of v${version} (request ${id.slice(0, 8)})`);
    if (Date.now() - told < 60_000) return;
    told = Date.now();
    void import("./uplink.ts").then((m) => m.sendNotice({ ws: "system", kind: "notify", level: "warn", title: "Update waiting for your approval",
      body: `A terminal on ${hostname().slice(0, 60)} asked to install Doroko v${version} (request ${id.slice(0, 8)}). Approve it on the device's page, but only if you started it.`, page: "devices" })).catch(() => {});
  }, 1500).unref?.();
}
