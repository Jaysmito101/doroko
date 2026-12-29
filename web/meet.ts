import type { MeetMode, MeetView } from "../shared/meet.ts";
import { accountDevices, currentRevocations, syncAccount } from "./accountkey.ts";
import { api, rpc } from "./api.ts";
import { saveBehind, saveMeet } from "./meetcopy.ts";
import { onRtcChange, openDevices } from "./rtcrpc.ts";

/** How devices are found is a setting they keep between them (daemon/replica.ts). On the first one that takes it: the others hear it from that one. */
async function ask(method: "meet.get" | "meet.set", params: Record<string, unknown>): Promise<MeetView> {
  const devices = await api<{ id: string; online: boolean }[]>("/api/devices");
  let last = "Connect one of your devices first: they keep these settings.";
  for (const d of devices.ok ? devices.data.filter((x) => x.online) : []) {
    try { const r = await rpc<MeetView>(d.id, method, params); await take(d.id, r).catch(() => {}); return r; }
    catch (e) { last = (e as Error).message; }
  }
  throw new Error(last);
}
export const meetView = () => ask("meet.get", {});
export const setMeet = (change: { mode?: MeetMode; relays?: string[] }) => ask("meet.set", change);

/**
 * Take over what a device says. The secret changes with every removal, and carries the number of the signed list of removed keys it was made
 * under. So this browser takes one only when it has that very list, and never from a device that is on it: one that was removed while this
 * browser was closed may be the first to answer. An older one is from a device that has yet to hear of the removal itself. Returns whether it was taken.
 */
async function take(dev: string, r: MeetView): Promise<boolean> {
  const seq = async () => (await currentRevocations())?.seq ?? -1, s = r.settings;
  // only devices that were not removed are listed
  const listed = async () => (await accountDevices()).devices.some((d) => d.id === dev);
  if ((s && s.seq > await seq()) || !await listed()) await syncAccount(dev);
  if (!await listed()) return false;
  if (s) await saveBehind(dev, r.catchup, s.relays);
  if (s && s.seq !== await seq()) return false;
  await saveMeet(s);
  return true;
}

const RENEW_MS = 60_000, SOON_MS = 20_000;
const renewed = new Map<string, number>();
/** A device is connected: hear of a new choice, or of the new secret after something was removed. */
export async function renewMeet(dev: string) {
  const before = renewed.get(dev) ?? 0;
  if (Date.now() - before < RENEW_MS) return;
  renewed.set(dev, Date.now());
  try {
    if (await take(dev, await rpc<MeetView>(dev, "meet.get"))) return;
    setTimeout(() => { renewed.delete(dev); if (openDevices().includes(dev)) void renewMeet(dev); }, SOON_MS); // it makes a new secret, or hears of one, any moment
  } catch { renewed.set(dev, before); /* the next connection tries again */ }
}
onRtcChange(() => { for (const dev of openDevices()) void renewMeet(dev); });
