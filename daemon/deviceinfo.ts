import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deviceSaysText, type AccountCred } from "../shared/account.ts";
import { writeAtomic } from "./atomicfile.ts";
import { verifySignature, type Identity } from "./identity.ts";
import { configDir } from "./paths.ts";

/**
 * What each of the owner's devices runs on and when it was last up, kept alike on all of them (daemon/shelf.ts), so the list of devices
 * does not come from the server. A device signs what it says about itself and says it again every few minutes: the time of the last one is
 * when it was last seen. The name, group and favorite a person gives a device are in the shared settings (daemon/replica.ts).
 */
export type About = { os: string; arch: string; version: string; protocol: number };
/** `gone`: Doroko was removed from it. Its key stays valid until a browser that holds the account key takes it out of the account. */
type Entry = About & { at: number; gone?: true; sig: string };
export const BEAT_MS = 5 * 60_000;
const SHORT = /^[\w.+-]{1,32}$/;
const file = () => join(configDir(), "deviceinfo.json");
let store: Record<string, Entry> | null = null;
function state() {
  if (store) return store;
  store = {};
  try { const j = JSON.parse(readFileSync(file(), "utf8")); if (j && typeof j === "object" && !Array.isArray(j)) store = j as Record<string, Entry>; } catch { /* none yet */ }
  return store;
}
const save = () => { mkdirSync(configDir(), { recursive: true, mode: 0o700 }); writeAtomic(file(), JSON.stringify(state())); };
const signedText = (dev: string, e: Omit<Entry, "sig">) => new TextEncoder().encode(deviceSaysText(dev, e));

/** Say what this device is, if that changed or was a while ago. Returns whether there is something new to pass on. */
export function publish(dev: string, identity: Identity, about: About, now = Date.now(), gone = false): boolean {
  const s = state(), had = s[dev];
  if (!gone && had && !had.gone && now - had.at < BEAT_MS && had.at <= now && had.os === about.os && had.arch === about.arch && had.version === about.version && had.protocol === about.protocol) return false;
  const e = { os: about.os, arch: about.arch, version: about.version, protocol: about.protocol, at: Math.max(now, (had?.at ?? 0) + 1), ...(gone ? { gone: true as const } : {}) };
  s[dev] = { ...e, sig: identity.sign(signedText(dev, e)) };
  save();
  return true;
}
const known = (members: AccountCred[]) => { const ids = new Set(members.map((m) => m.dev)); return Object.entries(state()).filter(([dev]) => ids.has(dev)); };
export const have = (members: AccountCred[]): Record<string, string> => Object.fromEntries(known(members).map(([dev, e]) => ["d:" + dev, `${e.at}.${e.sig.slice(0, 12)}`]));
export const get = (dev: string): Entry | undefined => state()[dev];
export function put(dev: string, v: unknown, members: AccountCred[], now = Date.now()) {
  const e = v as Partial<Entry> | null, s = state();
  if (!e || !Number.isSafeInteger(e.at) || e.at! > now + 5 * 60_000 || (s[dev]?.at ?? 0) >= e.at! || ![e.os, e.arch, e.version].every((x) => typeof x === "string" && SHORT.test(x))
    || !Number.isSafeInteger(e.protocol) || typeof e.sig !== "string" || !/^[0-9a-f]{128}$/.test(e.sig)) return;
  const entry: Entry = { os: e.os!, arch: e.arch!, version: e.version!, protocol: e.protocol!, at: e.at!, ...(e.gone === true ? { gone: true as const } : {}), sig: e.sig };
  if (!members.some((m) => m.dev === dev && verifySignature(m.pk, signedText(dev, entry), entry.sig))) return;
  s[dev] = entry;
  for (const id of Object.keys(s)) if (!members.some((m) => m.dev === id)) delete s[id]; // a device that left takes its record along
  save();
}
/** `gone`: its own signature saying so, which a browser checks before it takes the device out of the account for good. */
export const list = (members: AccountCred[]) => new Map<string, About & { seen: number; gone?: string }>(known(members).map(([dev, { os, arch, version, protocol, at, gone, sig }]) => [dev, { os, arch, version, protocol, seen: at, ...(gone ? { gone: sig } : {}) }]));

type Named = { id: string; name: string; own: string };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/**
 * The device a person means by the name they gave it in the shared settings. A device's own name always wins, and a name two devices have
 * means neither: one device can never take over what another is called.
 */
export function byName(name: string, devices: Named[]): string | undefined {
  if (devices.some((d) => same(d.own, name))) return undefined;
  const found = devices.filter((d) => same(d.name, name));
  return found.length === 1 ? found[0]!.id : undefined;
}
/** What to call a device where the name is used to reach it again. */
export const callable = (d: Named, devices: Named[]) => byName(d.name, devices) === d.id ? d.name : d.own;
/** For tests. */
export const _reset = () => { store = null; };
