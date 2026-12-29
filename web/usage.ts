import { FEATURES, MAX_USED, PAGES, USAGE_AGENTS, pageOf, parseUsed, type Page, type Used } from "../shared/usage.ts";
import type { Route } from "./router.ts";
import { STATIC, UMAMI } from "./build.ts";

/**
 * Usage statistics, for a server that keeps them (server/usage.ts). They go to Doroko's own server over the dashboard connection, which
 * passes them on: no outside script ever runs in this page, where the account's keys are. Losing some is fine; nothing waits for them.
 *
 * The static version has no server, so this file itself tells the Umami it was built with, the only other address its page may reach. It says no
 * account and no device: Umami makes its own anonymous visitor out of the address and the browser. A browser that asks not to be tracked is not.
 */
const unwanted = () => typeof navigator === "undefined" || (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true || navigator.doNotTrack === "1";
export const COUNTED = !!UMAMI && !unwanted();
type Send = (path: string, method: string, body: unknown) => Promise<{ ok: boolean; data: any }>;
let send: Send | undefined, off = STATIC && !COUNTED, waiting: Used[] = [], timer: ReturnType<typeof setTimeout> | undefined, last: Page | undefined;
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
  if (UMAMI) return tell(UMAMI, events);
  try {
    const r = await send!("/api/usage", "POST", { events, screen: `${screen.width}x${screen.height}`, language: navigator.language });
    if (r.ok && r.data?.on === false) off = true; // this server keeps none: stop until the app is opened again
  } catch { /* the server is away */ }
}

let missed = 0;
async function tell(to: NonNullable<typeof UMAMI>, events: Used[]) {
  for (const e of events) {
    const at = "page" in e ? { url: e.page, title: PAGES[e.page] } : { url: e.did.startsWith("welcome.") ? "/welcome" : "/device", name: FEATURES[e.did]!, ...(e.agent ? { data: { agent: e.agent } } : {}) };
    const sent = fetch(to.url + "/api/send", {
      method: "POST", mode: "cors", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", keepalive: true, headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "event", payload: { website: to.website, hostname: location.hostname, screen: `${screen.width}x${screen.height}`, language: navigator.language, ...at } }),
    }).then((r) => r.ok, () => false).then((ok) => { missed = ok ? 0 : missed + 1; if (missed >= 3) off = true; }); // blocked or away: not again until the app is opened anew
    if (!document.hidden) await sent; // one at a time, as the first makes the visitor; all at once when the page may be gone next
    if (off) return;
  }
}

/** The static version only: the first page was opened, or something happened that a server would have seen itself. */
export const sawWelcome = () => { if (UMAMI) add({ page: "/welcome" }); };
export const happened = (did: "account.click" | "account.create" | "account.recover" | "device.command" | "device.add" | "welcome.try" | "welcome.open" | "welcome.source") => { if (UMAMI) add({ did }); };
export function sawPage(route: Route) {
  const page = pageOf(route.parts, route.q);
  if (page === last) return;
  last = page;
  add({ page });
}
/** A request to a device succeeded: counted when it is one of the things people do (shared/usage.ts), and never with what was in it. */
export function didOnDevice(method: string, params: Record<string, unknown>) {
  if (!Object.hasOwn(FEATURES, method) || (method === "chat.react" && params.set === false)) return; // taking one back is not another one
  add({ did: method, ...(USAGE_AGENTS.includes(params.agent as string) ? { agent: params.agent as string } : {}) });
}
