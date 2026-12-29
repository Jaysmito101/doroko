import type { MeetMode, MeetView } from "../shared/meet.ts";
import { api, rpc } from "./api.ts";
import { saveMeet } from "./meetcopy.ts";
import { onRtcChange, openDevices } from "./rtcrpc.ts";

/** How devices are found is a setting they keep between them (daemon/replica.ts). On the first one that takes it: the others hear it from that one. */
async function ask(method: "meet.get" | "meet.set", params: Record<string, unknown>): Promise<MeetView> {
  const devices = await api<{ id: string; online: boolean }[]>("/api/devices");
  let last = "Connect one of your devices first: they keep these settings.";
  for (const d of devices.ok ? devices.data.filter((x) => x.online) : []) {
    try { const r = await rpc<MeetView>(d.id, method, params); await saveMeet(r.settings); return r; }
    catch (e) { last = (e as Error).message; }
  }
  throw new Error(last);
}
export const meetView = () => ask("meet.get", {});
export const setMeet = (change: { mode?: MeetMode; relays?: string[] }) => ask("meet.set", change);

const RENEW_MS = 60_000;
let renewedAt = 0;
/** A device is connected: hear of a new choice, or of the new secret after something was removed. */
export async function renewMeet(dev: string) {
  if (Date.now() - renewedAt < RENEW_MS) return;
  const before = renewedAt;
  renewedAt = Date.now();
  try { await saveMeet((await rpc<MeetView>(dev, "meet.get")).settings); } catch { renewedAt = before; /* the next connection tries again */ }
}
onRtcChange(() => { const dev = openDevices()[0]; if (dev) void renewMeet(dev); });
