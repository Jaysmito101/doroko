import type { UpdateApproval } from "../shared/updateapproval.ts";
import { APPROVAL_TTL_MS } from "../shared/updateapproval.ts";
import { dashboardApi, dashboardRpc } from "./live.ts";

/**
 * Update approvals of this browser for devices that are switched off. They go to the device straight from here once it is back; the server
 * keeps none. A device too old to connect at all is the one exception: the server hands it the approval when it next asks.
 */
const KEY = "doroko:approvals";
type Dev = { id: string; online: boolean; refused?: boolean; latest?: string; freshness?: string };
const read = (): Record<string, UpdateApproval> => { try { const v = JSON.parse(localStorage.getItem(KEY) ?? "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } };
const write = (v: Record<string, UpdateApproval>) => { try { if (Object.keys(v).length) localStorage.setItem(KEY, JSON.stringify(v)); else localStorage.removeItem(KEY); } catch { /* asked again next time */ } };
const drop = (dev: string) => { const all = read(); if (all[dev]) { delete all[dev]; write(all); } };

export const forgetApprovals = () => write({});
export const holdApproval = (a: UpdateApproval) => write({ ...read(), [a.dev]: a });
/** Whether this browser will send an approval for the release offered now. */
export const approvalHeld = (d: Dev) => { const a = read()[d.id]; return !!a && a.version === d.latest && d.freshness === "outdated" && Date.now() - a.iat < APPROVAL_TTL_MS; };
export const passThrough = async (approval: UpdateApproval, cliRequest?: string) => {
  const r = await dashboardApi<{ error?: string }>(`/api/devices/${approval.dev}/update`, "POST", { approval, cliRequest });
  if (!r.ok) throw new Error(r.data?.error ?? "Could not send the approval");
};

const sending = new Set<string>(), failed = new Map<string, number>();
/** Called with each fresh device list: sends what waited for a device that is back. */
export function sendApprovals(devices: Dev[], toDevice = (a: UpdateApproval): Promise<unknown> => dashboardRpc(a.dev, "daemon.update", { force: false, approval: a }), toServer: (a: UpdateApproval) => Promise<unknown> = (a) => passThrough(a)) {
  const all = read();
  for (const [id, a] of Object.entries(all)) if (!(Date.now() - a?.iat < APPROVAL_TTL_MS)) drop(id);
  for (const d of devices) {
    const a = all[d.id];
    if (!a || sending.has(d.id)) continue;
    if (!approvalHeld(d)) { drop(d.id); continue; } // installed meanwhile, expired, or another release by now
    if (!d.online && !d.refused) continue;
    sending.add(d.id);
    void (d.online ? toDevice(a) : toServer(a))
      .then(() => drop(d.id), () => { // it went away again, or refuses: after a few tries, approving anew on its page says why
        const n = (failed.get(d.id) ?? 0) + 1;
        failed.set(d.id, n);
        if (n >= 3) { failed.delete(d.id); drop(d.id); }
      })
      .finally(() => setTimeout(() => sending.delete(d.id), 60_000));
  }
}
