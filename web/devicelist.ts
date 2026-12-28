/**
 * The owner's devices as the devices themselves know each other (`mesh.list`, daemon/deviceinfo.ts): the names, groups and favorites from
 * the shared settings, what each runs on and when it was last up. The server only adds what it alone knows: which devices it lets in,
 * which are connected to it, and updates.
 */
export type Told = {
  id: string; /** The device's own name, and the one the person gave it. */ own: string; alias?: string; group?: string; favorite: boolean;
  os?: string; arch?: string; version?: string; protocol?: number; seen?: number; online?: boolean;
};
export type Listed = {
  id: string; name: string; online: boolean; os?: string; arch?: string; version?: string; protocol?: number; last_seen?: number;
  own?: string; alias?: string; group?: string; favorite?: boolean; /** The devices know this one, so its shared settings can be changed. */ shared?: boolean;
};

/** One list of both. `server`: whether `list` is what the server says now, or what this browser kept of it. */
export function mergeDevices(list: Listed[], told: Told[], server: boolean, now = Date.now()): Listed[] {
  const by = new Map(told.map((t) => [t.id, t]));
  const add = (d: Listed, t: Told): Listed => {
    // what a device connected to the server says there is the newest; the others may have heard of its update a moment later
    const about = t.version && !(server && d.online) ? { os: t.os, arch: t.arch, version: t.version, protocol: t.protocol } : {};
    const { alias: _a, group: _g, ...rest } = d;
    const own = (server ? d.name : d.own) || t.own; // one renamed on the server, before names were shared, keeps that name
    return { ...rest, ...about, name: t.alias || own, own, favorite: t.favorite, shared: true, last_seen: Math.max(d.last_seen ?? 0, t.online ? now : t.seen ?? 0),
      ...(t.alias ? { alias: t.alias } : {}), ...(t.group ? { group: t.group } : {}) };
  };
  const out = list.map((d) => { const t = by.get(d.id); by.delete(d.id); return t ? add(d, t) : d; });
  // Without the server, a device it never told this browser about still counts. With it, one it does not list was removed.
  if (!server) for (const t of by.values()) out.push(add({ id: t.id, name: t.own, online: false }, t));
  return out.sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
/** Whether a list on screen should be loaded again: more changed than the times. */
export const differs = (a: Told[], b: Told[]) => { const key = (l: Told[]) => JSON.stringify(l.map((t) => [t.id, t.own, t.alias, t.group, t.favorite, t.version])); return key(a) !== key(b); };
