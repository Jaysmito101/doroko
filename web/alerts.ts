import { BASE } from "./build.ts";
import { useEffect, useState } from "preact/hooks";
import type { AlertRule, AlertSettings, PushTarget } from "../shared/alerts.ts";
import { localState } from "./accountkey.ts";
import { api, rpc } from "./api.ts";

/**
 * What the person chose about alerts. The rules live on their devices, which keep them the same between them; whether this browser gets
 * alerts while Doroko is closed is a subscription of this browser, whose keys only those devices hold.
 */
let settings: AlertSettings | null = null;
const subs = new Set<() => void>(), emit = () => subs.forEach((f) => f());
const FLAG = "doroko:push";
const mine = () => { try { return localStorage.getItem(FLAG) ?? ""; } catch { return ""; } };
const remember = (id: string) => { try { if (id) localStorage.setItem(FLAG, id); else localStorage.removeItem(FLAG); } catch { /* asked again next time */ } };

/** On the first device that takes it: the others hear it from that one. */
async function ask(method: "alerts.get" | "alerts.set", params: Record<string, unknown>): Promise<AlertSettings> {
  const devices = await api<{ id: string; online: boolean }[]>("/api/devices");
  let last = "Connect one of your devices to change this.";
  for (const d of devices.ok ? devices.data.filter((x) => x.online) : []) {
    try { settings = await rpc<AlertSettings>(d.id, method, params); emit(); return settings; }
    catch (e) { last = /invalid request|unknown method/i.test((e as Error).message) ? "Update your device's daemon first" : (e as Error).message; }
  }
  throw new Error(last);
}
export const setAlerts = (change: { quiet: string | null } | { chat: { id: string; rule: AlertRule } } | { push: PushTarget } | { drop: string } | { test: string }) => ask("alerts.set", change);

export function useAlerts(): AlertSettings | null {
  const [, set] = useState(0);
  useEffect(() => { const f = () => set((n) => n + 1); subs.add(f); void ask("alerts.get", {}).catch(() => {}); return () => { subs.delete(f); }; }, []);
  return settings;
}

const b64u = (b: ArrayBuffer | null) => btoa(String.fromCharCode(...new Uint8Array(b ?? new ArrayBuffer(0)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const pushSupported = () => typeof PushManager !== "undefined" && "serviceWorker" in navigator && typeof Notification !== "undefined";
/** This browser is subscribed: its devices alert it, so an open tab in the background need not. */
export const pushOn = () => !!mine() && typeof Notification !== "undefined" && Notification.permission === "granted";
export const pushIdHere = mine;

function browserName(): string {
  const ua = navigator.userAgent, app = /Edg/.test(ua) ? "Edge" : /OPR/.test(ua) ? "Opera" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Browser";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${app} on ${os}` : app;
}

/** Subscribe this browser with a key pair of its own. The permission was given already. */
export async function enablePush(): Promise<void> {
  const by = (await localState()).clientPk;
  if (!by) throw new Error("This browser is not signed in to your account");
  const sw = await navigator.serviceWorker.ready;
  await (await sw.pushManager.getSubscription())?.unsubscribe(); // it belongs to a key that is gone
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const pub = await crypto.subtle.exportKey("raw", pair.publicKey), key = (await crypto.subtle.exportKey("jwk", pair.privateKey)).d!;
  const s = await sw.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pub });
  try {
    const had = mine();
    const now = await setAlerts({ push: { endpoint: s.endpoint, p256dh: b64u(s.getKey("p256dh")), auth: b64u(s.getKey("auth")), pub: b64u(pub), key, by, label: browserName() } });
    const id = b64hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(new URL(s.endpoint).href))).slice(0, 16);
    if (!now.push.some((x) => x.id === id)) throw new Error("Your device did not keep this browser");
    remember(id); emit();
    if (had && had !== id) await setAlerts({ drop: had }).catch(() => {});
  } catch (e) { await s.unsubscribe().catch(() => {}); throw e; }
}
const b64hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function disablePush(): Promise<void> {
  const id = mine();
  remember(""); emit();
  try { await (await (await navigator.serviceWorker?.getRegistration(BASE))?.pushManager?.getSubscription())?.unsubscribe(); } catch { /* the devices drop it when the push service says it is gone */ }
  if (id) await setAlerts({ drop: id }).catch(() => {});
}

/** Browsers renew or lose a subscription on their own: set it up again when this one no longer matches what the devices have. */
export async function keepPush(): Promise<void> {
  if (!pushOn() || !pushSupported()) return;
  const now = await ask("alerts.get", {}), s = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  if (!s || !now.push.some((x) => x.id === mine())) await enablePush();
}
