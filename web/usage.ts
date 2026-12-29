import { FEATURES, MAX_USED, USAGE_AGENTS, pageOf, parseUsed, type Page, type Used } from "../shared/usage.ts";
import type { Route } from "./router.ts";
import { STATIC } from "./build.ts";

/**
 * Usage statistics, for a server that keeps them (server/usage.ts). They go to Doroko's own server over the dashboard connection, which
 * passes them on: no outside script ever runs in this page, where the account's keys are. Losing some is fine; nothing waits for them.
 */
type Send = (path: string, method: string, body: unknown) => Promise<{ ok: boolean; data: any }>;
let send: Send | undefined, off = STATIC, waiting: Used[] = [], timer: ReturnType<typeof setTimeout> | undefined, last: Page | undefined;
const KEPT = "doroko:usage"; // what a reload cut off, for this tab only
export function configureUsage(s: Send) {
  send = s;
  if (typeof window === "undefined") return;
  try { const kept = parseUsed(JSON.parse(sessionStorage.getItem(KEPT) ?? "null")); sessionStorage.removeItem(KEPT); kept?.forEach(add); } catch { /* no storage */ }
  addEventListener("pagehide", () => { try { if (waiting.length) sessionStorage.setItem(KEPT, JSON.stringify(waiting)); } catch { /* no storage */ } waiting = []; });
  // put away, and perhaps closed next: say it now
  document.addEventListener("visibilitychange", () => { if (document.hidden && waiting.length) { clearTimeout(timer); void flush(); } });
}

function add(e: Used) {
  if (off || !send || waiting.length >= MAX_USED) return;
  waiting.push(e);
  timer ??= setTimeout(flush, 2000);
}
async function flush() {
  timer = undefined;
  if (!waiting.length) return;
  const events = waiting; waiting = [];
  try {
    const r = await send!("/api/usage", "POST", { events, screen: `${screen.width}x${screen.height}`, language: navigator.language });
    if (r.ok && r.data?.on === false) off = true; // this server keeps none: stop until the app is opened again
  } catch { /* the server is away */ }
}

export function sawPage(route: Route) {
  const page = pageOf(route.parts, route.q);
  if (page === last) return;
  last = page;
  add({ page });
}
/** A request to a device succeeded: counted when it is one of the things people do (shared/usage.ts), and never with what was in it. */
export function didOnDevice(method: string, params: Record<string, unknown>) {
  if (!Object.hasOwn(FEATURES, method)) return;
  add({ did: method, ...(USAGE_AGENTS.includes(params.agent as string) ? { agent: params.agent as string } : {}) });
}
