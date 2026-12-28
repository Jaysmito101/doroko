import { fingerprint } from "../shared/fingerprint.ts";
import { freshness, type Freshness } from "../shared/compareversion.ts";
/**
 * The owner's devices, put together from who knows what: the account record of this browser says which belong to the account
 * (web/accountkey.ts), the devices themselves what each runs on, its shared name and when it was last up (`mesh.list`,
 * daemon/deviceinfo.ts), and the server only which are connected to it, being added, or turned away as too old.
 */
export type Told = {
  id: string; pk?: string; /** The device's own name, and the one the person gave it. */ own: string; alias?: string; group?: string; favorite: boolean;
  os?: string; arch?: string; version?: string; protocol?: number; seen?: number; online?: boolean; /** Doroko was removed from it: its own signature saying so. */ gone?: string;
};
export type Listed = {
  id: string; name: string; online: boolean; os?: string; arch?: string; version?: string; protocol?: number; last_seen?: number; pk?: string; fingerprint?: string;
  own?: string; alias?: string; group?: string; favorite?: boolean; /** The devices know this one, so its shared settings can be changed. */ shared?: boolean;
  refused?: boolean; latest?: string; freshness?: Freshness; protocolAhead?: boolean;
};
/** What the server says is there now. */
export type Here = { latest: string; protocol: number; devices: Listed[] };
type Account = { devices: { id: string; name: string; pk: string }[]; removed: string[] };

export function mergeDevices(here: Here, told: Told[], account: Account, now = Date.now()): Listed[] {
  const removed = new Set(account.removed), rows = new Map<string, Listed>();
  const gone = new Set(told.flatMap((t) => t.gone && t.pk ? [t.pk] : [])); // by key: the same device may have been added again since
  for (const d of account.devices) if (!gone.has(d.pk)) rows.set(d.id, { id: d.id, name: d.name, own: d.name, pk: d.pk, online: false });
  for (const t of told) {
    if (t.gone || (t.pk && removed.has(t.pk))) continue;
    rows.set(t.id, { id: t.id, name: t.alias || t.own, own: t.own, pk: t.pk, online: false, favorite: t.favorite, shared: true, last_seen: t.online ? now : t.seen ?? 0,
      ...(t.version ? { os: t.os, arch: t.arch, version: t.version, protocol: t.protocol } : {}), ...(t.alias ? { alias: t.alias } : {}), ...(t.group ? { group: t.group } : {}) });
  }
  for (const d of here.devices) {
    if (d.pk && removed.has(d.pk)) continue;
    const t = rows.get(d.id); // what a connected device says of itself is the newest; the others may hear of its update a moment later
    rows.set(d.id, { ...t, ...d, name: t?.alias || t?.own || d.name, own: t?.own ?? d.name });
  }
  return [...rows.values()].map((d) => ({ ...d, latest: here.latest, ...(d.pk ? { fingerprint: fingerprint(d.pk) } : {}), ...(d.version && here.latest ? { freshness: freshness(d.version, here.latest, d.protocol, here.protocol), protocolAhead: (d.protocol ?? 1) > here.protocol } : {}) }))
    .sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
/** Whether a list on screen should be loaded again: more changed than the times. */
export const differs = (a: Told[], b: Told[]) => { const key = (l: Told[]) => JSON.stringify(l.map((t) => [t.id, t.own, t.alias, t.group, t.favorite, t.version, t.gone])); return key(a) !== key(b); };
