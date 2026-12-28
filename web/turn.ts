import type { TurnRelay, TurnSettings } from "../shared/turn.ts";
import { api, rpc } from "./api.ts";
import { forgetIce } from "./rtcrpc.ts";
import { saveTurnCopy, turnCopy } from "./turncopy.ts";

/** The owner's TURN relays live on their devices (daemon/replica.ts), which keep them the same between them. */
const RENEW_MS = 6 * 3600_000;
const keep = async (ice: unknown) => { if (await saveTurnCopy(ice)) forgetIce(); };

/** On the first device that takes it: the others hear it from that one. */
async function ask(method: "turn.get" | "turn.set", params: Record<string, unknown>): Promise<TurnSettings> {
  const devices = await api<{ id: string; online: boolean }[]>("/api/devices");
  let last = "Connect one of your devices first: they keep these settings.";
  for (const d of devices.ok ? devices.data.filter((x) => x.online) : []) {
    try { const r = await rpc<TurnSettings>(d.id, method, params); await keep(r.ice); return r; }
    catch (e) { last = (e as Error).message; }
  }
  throw new Error(last);
}
export const turnSettings = () => ask("turn.get", {});
export const addRelay = (add: TurnRelay) => ask("turn.set", { add });
export const removeRelay = (id: string) => ask("turn.set", { remove: id });

let renewing = false;
/** A device is connected: fetch fresh credentials when the copy is getting old. */
export async function renewTurn(dev: string) {
  if (renewing) return;
  renewing = true;
  try {
    if (Date.now() - (await turnCopy()).savedAt > RENEW_MS) await keep((await rpc<TurnSettings>(dev, "turn.get")).ice);
  } catch { /* the next connection tries again */ } finally { renewing = false; }
}
