import { ed25519 } from "@noble/curves/ed25519.js";
import type { PqAnswer, PqOffer } from "../shared/pqc.ts";
import { handshakeText, isDeviceAuth, type HandshakeKind } from "../shared/dashauth.ts";
import { checkDeviceAccount } from "./accountkey.ts";

/**
 * What this browser remembers about each device's encryption key, so a server relaying the key exchange cannot impersonate a device.
 * (Shared with the device by signing: see shared/dashauth.ts.) The key is remembered the first time, after the person compared its
 * fingerprint with `doroko fingerprint` on the device; afterwards a different key, or an unsigned handshake from a device that always signed,
 * is refused. The memory lives in this browser's storage: clearing site data means checking the fingerprint again.
 */
const STORE = "doroko.devicekeys.v1";
type Pins = Record<string, { idpk: string; name: string; at: number }>;

const store = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };
function load(): Pins { try { const j = JSON.parse(store()?.getItem(STORE) ?? "{}"); return j && typeof j === "object" ? j : {}; } catch { return {}; } }
function save(p: Pins) { try { store()?.setItem(STORE, JSON.stringify(p)); } catch { /* private mode: the key is checked again next time */ } }

const names = new Map<string, string>();
/** Pages that know the devices' names tell us, so the first-contact question can say which device it is about. */
export const noteDeviceNames = (list: { id: string; name: string }[]) => { for (const d of list) names.set(d.id, d.name); };
export const deviceNameOf = (id: string) => names.get(id) ?? load()[id]?.name ?? `device ${id.slice(0, 6)}`;

export const rememberedKey = (deviceId: string) => load()[deviceId]?.idpk;
/** The devices whose keys this browser remembers, with the fingerprint to compare. */
export async function listRemembered(): Promise<{ id: string; name: string; fingerprint: string; at: number }[]> {
  return Promise.all(Object.entries(load()).map(async ([id, p]) => ({ id, name: p.name, at: p.at, fingerprint: await fingerprintOf(p.idpk) })));
}
export const forgetDeviceKey = (deviceId: string) => { const p = load(); delete p[deviceId]; save(p); };
export const rememberDeviceKey = (deviceId: string, name: string, idpk: string) => { const p = load(); p[deviceId] = { idpk, name: name.slice(0, 64), at: Date.now() }; save(p); };

const unhex = (s: string) => Uint8Array.from(s.match(/.{2}/g)!, (h) => parseInt(h, 16));

/** "A1B2 C3D4 ...": the first 20 bytes of the key's SHA-256, as `doroko fingerprint` prints it (shared/fingerprint.ts is the same, for Node). */
export async function fingerprintOf(idpk: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", unhex(idpk)));
  const hex = Array.from(d.subarray(0, 20), (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return hex.match(/.{4}/g)!.join(" ");
}
export type Verdict =
  | { ok: true; state: "known" | "new" | "unsigned"; idpk?: string; fingerprint?: string }
  | { ok: false; reason: "bad-signature" | "changed" | "unsigned-after-signed" | "unsigned"; message: string };

/** Does this handshake really come from the device? (Nothing is remembered here: see `authenticate`.) */
export async function checkDevice(a: { deviceId: string; kind: HandshakeKind; scope: string; offer: PqOffer; answer: PqAnswer; auth: unknown; requireSigned?: boolean; pairing?: boolean }): Promise<Verdict> {
  const pinned = a.pairing ? undefined : rememberedKey(a.deviceId);
  if (!isDeviceAuth(a.auth)) {
    if (pinned) return { ok: false, reason: "unsigned-after-signed", message: "This device has signed its encrypted sessions before, but this one was not signed. The server may be trying to sit in the middle, so the session was not used." };
    if (a.requireSigned) return { ok: false, reason: "unsigned", message: "This device did not authenticate itself: update Doroko on it." };
    return { ok: true, state: "unsigned" };
  }
  let valid = false;
  try { valid = ed25519.verify(unhex(a.auth.sig), new TextEncoder().encode(handshakeText(a.kind, a.deviceId, a.scope, a.offer, a.answer)), unhex(a.auth.idpk)); } catch { valid = false; }
  if (!valid) return { ok: false, reason: "bad-signature", message: "The device's signature on the encrypted handshake is not valid: it was altered on the way, or it is not that device. The session was not used." };
  if (pinned && pinned !== a.auth.idpk) return { ok: false, reason: "changed", message: "This device's encryption key is not the one this browser remembers. If you reinstalled or reset it, forget the old key and check the new fingerprint; otherwise someone may be intercepting. The session was not used." };
  if (pinned) return { ok: true, state: "known", idpk: a.auth.idpk, fingerprint: await fingerprintOf(a.auth.idpk) };
  return { ok: true, state: "new", idpk: a.auth.idpk, fingerprint: await fingerprintOf(a.auth.idpk) };
}

export type Outcome = { ok: true; verified: boolean } | { ok: false; message: string; changed?: boolean };

/**
 * The whole decision for one handshake: check the signature; if the device is new, show its fingerprint and ask the person to compare it
 * with the one on the device (nothing is remembered, and the session is not used, unless they agree).
 */
export async function authenticate(a: { deviceId: string; deviceName: string; kind: HandshakeKind; scope: string; offer: PqOffer; answer: PqAnswer; auth: unknown; requireSigned?: boolean; confirm?: (text: string) => boolean }): Promise<Outcome> {
  const v = await checkDevice(a);
  if (!v.ok) return { ok: false, message: v.message, changed: v.reason === "changed" };
  if (v.state === "unsigned") return { ok: true, verified: false };
  let accountVerified: boolean;
  try { accountVerified = await checkDeviceAccount(a.deviceId, v.idpk, (a.auth as { cred?: unknown }).cred,
    handshakeText(a.kind, a.deviceId, a.scope, a.offer, a.answer), (a.auth as { pq?: unknown }).pq); }
  catch (e) { return { ok: false, message: (e as Error).message }; }
  if (v.state === "new") {
    const ask = a.confirm ?? ((t: string) => (typeof confirm === "function" ? confirm(t) : false));
    const yes = accountVerified || ask(`First time connecting to "${a.deviceName}" with a key that only that device can sign.\n\nIts key fingerprint is:\n\n   ${v.fingerprint}\n\nOn that device run:  doroko fingerprint\nand check the two match exactly. If they do not, someone is intercepting: choose Cancel.`);
    if (!yes) return { ok: false, message: "You did not confirm the device's key, so the session was not used." };
    rememberDeviceKey(a.deviceId, a.deviceName, v.idpk!);
  }
  return { ok: true, verified: true };
}
