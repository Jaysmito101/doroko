import { githubApi } from "./githubvault.ts";
import { configureUsage, didOnDevice } from "./usage.ts";
import { noteDeviceNames } from "./devicekeys.ts";
import { ServerAway, dashboardApi, dashboardRpc, deviceOnline, devicePairRpc, devicesChanged, noteDevices, type LiveEvent, liveActive, useLiveEvents } from "./live.ts";
import { onRtcChange, openDevices } from "./rtcrpc.ts";
import { renewMeet } from "./meet.ts";
import { renewTurn } from "./turn.ts";
import { sendApprovals } from "./approvals.ts";
import { validateSignedReleaseShape } from "../shared/release.ts";
import { BASE, STATIC } from "./build.ts";
import { differs, mergeDevices, type Here, type Listed, type Told } from "./devicelist.ts";
import { readCachedSchedule, writeCachedSchedule } from "./chats-cache.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import { accountDevices, browserSigner, configureAccountKey, onAccountChange, retireGone, syncAccount } from "./accountkey.ts";


configureAccountKey((path, method, body) => api(path, method, body), (dev, method, params) => rpc(dev, method, params), devicePairRpc);
configureUsage((path, method, body) => api(path, method, body));


export type ApiResult<T> = { ok: boolean; status: number; data: T };

export async function restoreAccount(): Promise<string | null> {
  const signer = await browserSigner();
  if (!signer) return null;
  // Same canonical account ID as identity registration. KeyGate waits for
  // the authenticated socket before mounting any account content.
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signer.root));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

export async function api<T = any>(path: string, method = "GET", body?: unknown): Promise<ApiResult<T>> {
  if (path === "/api/account" && STATIC) return { ok: true, status: 200, data: { accountId: await restoreAccount() } as T };
  if (path.startsWith("/api/github/")) return githubApi(path, method, body, api, rpc) as Promise<ApiResult<T>>;
  if (path === "/api/devices" && method === "GET") return devices() as Promise<ApiResult<any>>;
  if (STATIC || !path.startsWith("/api/identity/")) {
    const r = await dashboardApi<T>(path, method, body);
    if (r.status === 401) window.dispatchEvent(new Event("doroko:unauth"));
    return r;
  }
  const res = await fetch(path, {
    method,
    credentials: "omit",
    headers: { "content-type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data: data as T };
}

/** The list as it was last time, to show the saved chats by while this one is asked for. None of them counts as online. */
const LAST = "@devices";
export const savedDevices = async (): Promise<Listed[]> => { const v = (await readCachedSchedule<Listed[]>(LAST))?.value; return Array.isArray(v) ? v.map((d) => ({ ...d, online: false })) : []; };
/** The devices (web/devicelist.ts). While the server is away: which of them this tab reaches without it. */
const HERE = "@here";
/** Without a server, the release this app was published with says what is newest (scripts/build-web.ts). Looked up again now and then. */
let published: { at: number; v: Promise<{ latest: string; protocol: number }> } | undefined;
function publishedRelease() {
  if (!published || Date.now() - published.at > 30 * 60_000) published = { at: Date.now(), v: fetch(BASE + "release.sig.json", { cache: "no-cache" }).then((r) => r.ok ? r.json() : null).catch(() => null)
    .then((s: unknown) => validateSignedReleaseShape(s) ? { latest: s.manifest.version, protocol: s.manifest.protocol } : { latest: "", protocol: 0 }) };
  return published.v;
}
type AnyDevice = Listed;
async function devices(): Promise<ApiResult<AnyDevice[]>> {
  let r: ApiResult<Here>, live = true;
  told ??= (await readCachedSchedule<Told[]>(TOLD))?.value ?? [];
  if (Date.now() - askedAt > 10_000) void askDevices();
  try {
    r = await dashboardApi<Here>("/api/devices?here=1", "GET", undefined);
    if (r.status === 401) window.dispatchEvent(new Event("doroko:unauth"));
    if (!r.ok || !Array.isArray(r.data?.devices)) return { ...r, ok: false, data: r.data as any };
  } catch (e) {
    if (!(e instanceof ServerAway)) throw e;
    const saved = STATIC ? await publishedRelease() : (await readCachedSchedule<Pick<Here, "latest" | "protocol">>(HERE))?.value;
    r = { ok: true, status: 200, data: { latest: saved?.latest ?? "", protocol: saved?.protocol ?? 0, devices: [] } }; live = false;
  }
  const now = Date.now(), account = await accountDevices(), all = mergeDevices(r.data, told, account, now);
  if (!live && !all.length && !STATIC) throw new ServerAway();
  noteDevices(all);
  const list = all.map((d) => { const online = deviceOnline(d.id); return { ...d, online, ...(online ? { last_seen: now } : {}) }; });
  if (live) void writeCachedSchedule(HERE, { latest: r.data.latest, protocol: r.data.protocol });
  if (live || STATIC) sendApprovals(list);
  noteDeviceNames(list); // so a first-contact question can name the device
  if (list.length || live) void writeCachedSchedule(LAST, list);
  return { ok: true, status: 200, data: list };
}
/** What the devices last said about each other (web/devicelist.ts), kept encrypted in this browser. */
const TOLD = "@told";
let told: Told[] | undefined, askedAt = 0;
/** Ask a device this tab is already connected to; never opens a connection for it. */
async function askDevices() {
  askedAt = Date.now();
  for (const dev of openDevices()) {
    try { heard(await withNew(await rpc<Told[]>(dev, "mesh.list"))); void renewTurn(dev); void renewMeet(dev); compare(dev); return; } catch { /* the next one may answer */ }
  }
}
/** After one was added: hear about it now. */
export const askNow = () => askDevices().then(devicesChanged);
/** One that was just added is news to the others for up to a minute: what this tab is connected to can speak for itself. */
async function withNew(list: Told[]): Promise<Told[]> {
  if (!Array.isArray(list)) return list;
  const open = openDevices().filter((dev) => !list.find((t) => t.id === dev)?.version).slice(0, 4);
  const own = await Promise.all(open.map((dev) => rpc<Told[]>(dev, "mesh.list").then((l) => l.find((t) => t.id === dev), () => undefined)));
  return own.reduce((all, t) => t ? [...all.filter((x) => x.id !== t.id), t] : all, list);
}
/** As soon as the first device is connected: from then on this browser can start without the server. */
let heardHere = false, hearing = false;
onRtcChange(() => {
  if (heardHere || hearing || !openDevices().length) return;
  hearing = true;
  void askDevices().finally(() => { hearing = false; });
});
/** Who belongs to the account, compared with a device once a minute, or when this browser learned something (web/accountkey.ts). */
let comparedAt = 0;
function compare(dev: string, now = false) {
  if (!now && Date.now() - comparedAt < 60_000) return;
  comparedAt = Date.now();
  void syncAccount(dev).then((news) => { if (news) devicesChanged(); }, () => {});
}
onAccountChange(() => { const dev = openDevices()[0]; if (dev) compare(dev, true); else comparedAt = 0; });
function heard(list: Told[]) {
  if (!Array.isArray(list)) return;
  const was = told ?? [];
  told = list; heardHere = true; askedAt = Date.now();
  void writeCachedSchedule(TOLD, list);
  void retireGone(list).catch(() => {});
  if (differs(was, list)) devicesChanged();
}
/** Change a device's shared name, group or favorite, on whichever device can be reached: it passes it on to the others. */
export async function setShared(id: string, changes: { field: "name" | "group" | "favorite"; value: string }[]) {
  const r = await devices(), online = r.data.filter((d) => d.online && d.shared).map((d) => d.id);
  const through = [...new Set([...openDevices(), ...online])];
  if (!through.length) throw new Error("This needs one of your devices online: they keep these settings.");
  let last: unknown;
  for (const dev of through) {
    try { for (const c of changes) heard(await rpc<Told[]>(dev, "mesh.set", { id, ...c })); return; } catch (e) { last = e; }
  }
  throw last;
}

/** Call an allowlisted method on a device daemon. Throws Error(message) on failure. */
export async function rpc<T = any>(deviceId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  // A device runs only a few requests at once and answers "device busy" BEFORE running anything, so asking again is always safe.
  // (A screen that wants many things at once, like a commit with several images, just waits its turn.)
  for (let attempt = 0; ; attempt++) {
    try { const r = await dashboardRpc<T>(deviceId, method, params); didOnDevice(method, params); return r; }
    catch (e) {
      if (attempt >= 6 || !(e instanceof Error) || e.message !== "device busy") throw e;
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1) + Math.random() * 120));
    }
  }
}

// ---------- toasts ----------
type Toast = { id: number; msg: string; bad: boolean };
let toasts: Toast[] = [], nextId = 1;
const subs = new Set<() => void>();
export function toast(msg: string, bad = false) {
  const t = { id: nextId++, msg, bad };
  toasts = [...toasts, t].slice(-3);
  subs.forEach((f) => f());
  setTimeout(() => { toasts = toasts.filter((x) => x !== t); subs.forEach((f) => f()); }, bad ? 6000 : 3000);
}
export function useToasts(): Toast[] {
  const [, set] = useState(0);
  useEffect(() => { const f = () => set((n) => n + 1); subs.add(f); return () => { subs.delete(f); }; }, []);
  return toasts;
}

// ---------- data loading hook ----------
/** Loads data, reloads on key change, optionally polls (paused while the tab is hidden). */
/** The top bar's refresh: everything loaded with useLoad on screen fetches again. */
export const REFRESH_EVENT = "doroko:refresh";
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[], pollMs = 0, live?: (e: LiveEvent) => boolean) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn); fnRef.current = fn;
  const liveRef = useRef(live); liveRef.current = live;
  const last = useRef(0);
  const reload = useRef(async () => {});
  reload.current = async () => {
    last.current = Date.now();
    try { setData(await fnRef.current()); setError(""); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setLoading(false);
  };
  useEffect(() => {
    let alive = true;
    setLoading(true);
    reload.current();
    if (!pollMs) return;
    // While the live socket is up, a change arrives as an event; the timer only has to catch what events can't (and keeps the session warm).
    const t = setInterval(() => { if (alive && !document.hidden && Date.now() - last.current >= (liveActive() ? Math.max(pollMs * 4, 30_000) - 500 : 0)) reload.current(); }, pollMs);
    return () => { alive = false; clearInterval(t); };
  }, deps);
  useEffect(() => { const f = () => void reload.current(); addEventListener(REFRESH_EVENT, f); return () => removeEventListener(REFRESH_EVENT, f); }, []);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLiveEvents((e) => {
    if (!liveRef.current?.(e)) return;
    clearTimeout(pending.current);
    pending.current = setTimeout(() => reload.current(), 150); // a burst of events is one reload
  }, []);
  return { data, error, loading, reload: () => reload.current(), setData };
}

export const ago = (ms: number) => {
  if (!ms) return "never";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ms).toLocaleDateString();
};
export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
