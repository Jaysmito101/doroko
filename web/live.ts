import { useEffect } from "preact/hooks";

/**
 * Live updates: one websocket to the server. It carries only hints ("this device went offline", "something changed in this
 * workspace"); pages react by reloading what they show through the normal authenticated API. If the socket is down the pages
 * simply fall back to their timers, so nothing depends on it.
 */
export type LiveEvent =
  | { t: "online"; dev: string; online: boolean }
  | { t: "changed"; dev: string; ws: string; ev: "fs" | "git" };

let sock: WebSocket | null = null;
let open = false;
let retry = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = true;
const listeners = new Set<(e: LiveEvent) => void>();
const watches = new Map<string, number>(); // "dev/ws" -> how many components watch it
let lastEvent = 0;

export const liveActive = () => open;

function sendSubs() {
  if (!sock || !open) return;
  const items = [...watches.keys()].slice(0, 20).map((k) => { const [dev, ws] = k.split("/"); return { dev, ws }; });
  try { sock.send(JSON.stringify({ t: "sub", items })); } catch {}
}

function connect() {
  if (stopped || sock) return;
  let s: WebSocket;
  try { s = new WebSocket(location.origin.replace(/^http/, "ws") + "/ws/dashboard"); } catch { return schedule(); }
  sock = s;
  s.onopen = () => { open = true; retry = 0; sendSubs(); };
  s.onmessage = (m) => {
    try {
      const e = JSON.parse(String(m.data));
      if (e?.t === "online" || e?.t === "changed") { lastEvent = Date.now(); listeners.forEach((f) => f(e)); }
    } catch {}
  };
  s.onclose = (ev) => {
    open = false; sock = null;
    if (ev.code === 4003 || ev.code === 1008) return; // session ended / we misbehaved: the normal HTTP calls handle login; do not hammer
    schedule();
  };
  s.onerror = () => {}; // onclose follows
}
function schedule() {
  if (stopped) return;
  clearTimeout(timer);
  timer = setTimeout(() => { timer = undefined; connect(); }, Math.min(30_000, 1000 * 2 ** Math.min(retry++, 5)) * (0.7 + Math.random() * 0.6));
}
function retain() { if (stopped) { stopped = false; connect(); } }
function release() {
  if (listeners.size === 0 && watches.size === 0) { stopped = true; clearTimeout(timer); timer = undefined; sock?.close(1000); sock = null; open = false; }
}

/** Calls `fn` for every live event while the component is mounted. */
export function useLiveEvents(fn: (e: LiveEvent) => void, deps: unknown[] = []) {
  useEffect(() => {
    const f = (e: LiveEvent) => fn(e);
    listeners.add(f); retain();
    return () => { listeners.delete(f); release(); };
  }, deps);
}

/** Ask the device to watch this workspace while the component is mounted. */
export function useWatch(dev: string, ws: string) {
  useEffect(() => {
    const k = dev + "/" + ws;
    watches.set(k, (watches.get(k) ?? 0) + 1); retain(); sendSubs();
    return () => {
      const n = (watches.get(k) ?? 1) - 1;
      if (n <= 0) watches.delete(k); else watches.set(k, n);
      sendSubs(); release();
    };
  }, [dev, ws]);
}
