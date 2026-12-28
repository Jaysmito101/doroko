import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AccountCred } from "../shared/account.ts";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { seal, type InboxPublic } from "../shared/sealbox.ts";
import { writeAtomic } from "./atomicfile.ts";
import { verifySignature, type Identity } from "./identity.ts";
import { configDir } from "./paths.ts";

/**
 * Each device's list of chats, on all of the owner's devices, so the list of one that is switched off can still be shown. A list is sealed
 * to the account's inbox key, whose secret only the owner's browsers have: the devices carry each other's lists without being able to read
 * them. The device a list is about signs it, so nobody can pass off another.
 */
type Entry = { at: number; sealed: string; sig: string };
type Store = { lists: Record<string, Entry>; /** What this device's own list said when it was last sealed (sealing the same text twice gives two different ones). */ digest?: string };
const MAX = 150, MAX_SEALED = 400_000, FIELDS = ["id", "agent", "ws", "title", "createdAt", "updatedAt", "at", "turns", "running", "last", "model", "preview", "resolved", "branch"] as const;
const file = () => join(configDir(), "chatlists.json");
let store: Store | null = null;
function state(): Store {
  if (store) return store;
  store = { lists: {} };
  try { const j = JSON.parse(readFileSync(file(), "utf8")); if (j?.lists && typeof j.lists === "object") store = { lists: j.lists, ...(typeof j.digest === "string" ? { digest: j.digest } : {}) }; } catch { /* none yet */ }
  return store;
}
const save = () => { mkdirSync(configDir(), { recursive: true, mode: 0o700 }); writeAtomic(file(), JSON.stringify(state())); };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const signedText = (dev: string, e: Pick<Entry, "at" | "sealed">) => new TextEncoder().encode(`doroko-chatlist-v1|${dev}|${e.at}|${sha(e.sealed)}`);

/** Seal this device's list again if it changed. Returns whether it did. */
export async function publish(dev: string, identity: Identity, pub: InboxPublic, chats: ThreadSummary[], now = Date.now()): Promise<boolean> {
  const rows = chats.slice(0, MAX).map((t) => Object.fromEntries(FIELDS.flatMap((f) => (t as Record<string, unknown>)[f] === undefined ? [] : [[f, (t as Record<string, unknown>)[f]]])));
  const text = JSON.stringify(rows), digest = sha(JSON.stringify(pub) + text), s = state();
  if (s.digest === digest && s.lists[dev]) return false;
  const e = { at: Math.max(now, (s.lists[dev]?.at ?? 0) + 1), sealed: await seal(pub, JSON.stringify({ dev, chats: rows })) };
  if (e.sealed.length > MAX_SEALED) return false;
  s.lists[dev] = { ...e, sig: identity.sign(signedText(dev, e)) }; s.digest = digest;
  save();
  return true;
}
export function have(members: AccountCred[]): Record<string, string> {
  const known = new Set(members.map((m) => m.dev));
  return Object.fromEntries(Object.entries(state().lists).filter(([dev]) => known.has(dev)).map(([dev, e]) => ["c:" + dev, `${e.at}.${e.sig.slice(0, 12)}`]));
}
export const get = (dev: string): Entry | undefined => state().lists[dev];
export function put(dev: string, v: unknown, members: AccountCred[], now = Date.now()) {
  const e = v as Partial<Entry> | null, s = state(), had = s.lists[dev];
  if (!e || !Number.isSafeInteger(e.at) || e.at! > now + 5 * 60_000 || (had && had.at >= e.at!) || typeof e.sealed !== "string" || e.sealed.length > MAX_SEALED
    || !/^s1\.[A-Za-z0-9+/]+={0,2}$/.test(e.sealed) || typeof e.sig !== "string" || !/^[0-9a-f]{128}$/.test(e.sig)) return;
  const entry: Entry = { at: e.at!, sealed: e.sealed, sig: e.sig };
  if (!members.some((m) => m.dev === dev && verifySignature(m.pk, signedText(dev, entry), entry.sig))) return;
  s.lists[dev] = entry;
  for (const id of Object.keys(s.lists)) if (!members.some((m) => m.dev === id)) delete s.lists[id]; // a device that left takes its list along
  save();
}
/** For a browser of the account: every list but this device's own (the live one is better). */
export const others = (self: string, members: AccountCred[]) => Object.keys(have(members)).map((k) => k.slice(2)).filter((dev) => dev !== self).map((dev) => ({ dev, at: state().lists[dev]!.at, sealed: state().lists[dev]!.sealed }));
/** For tests. */
export const _reset = () => { store = null; };
