import { DAEMON_VERSION } from "../shared/version.ts";
import { FEATURES, PAGES, parseUsed, type Used } from "../shared/usage.ts";
import { config } from "./config.ts";
import { err, json, readJson } from "./http.ts";
import { hit } from "./ratelimit.ts";
import { slog } from "./slog.ts";

/**
 * Usage statistics in the operator's own Umami (DOROKO_UMAMI_URL and DOROKO_UMAMI_WEBSITE; off without them). The dashboard says which page
 * or feature was used (shared/usage.ts) and this server adds what happens here: sign-ins, devices, shares. "Who" is the start of the
 * account ID. Never sent: names, messages, paths, code, or the detail of an activity entry.
 */
type Event = { user: string; ip: string; name?: string; url: string; title?: string; data?: Record<string, string>; ua?: string; os?: string; screen?: string; language?: string };

/** Activity entries (server/audit.ts) that say someone used something, and what they are called in the statistics. */
const ACTIVITY: Record<string, string> = {
  account_key_created: "Account created", login: "Signed in", browser_pair_approved: "Browser paired", enroll_token_created: "Install command created",
  device_enrolled: "Device added", device_reenrolled: "Device reinstalled", device_removed: "Device removed", device_uninstalled: "Device uninstalled",
  device_update_approved: "Update approved", share_created: "Public link created", share_revoked: "Public link revoked",
  server_relay_on: "Server relay turned on", server_relay_off: "Server relay turned off", turn_relay_added: "TURN relay added",
};
const MAX_WAITING = 500, WAIT_MS = 4000;
export const whoIs = (user: string) => user.slice(0, 16);

const browsers = new Map<string, string>(); // the browser an account last used, for what has no browser of its own
export const noteBrowser = (user: string, ua: string) => {
  if (!config.umami || !ua) return;
  browsers.delete(user); browsers.set(user, ua);
  if (browsers.size > 5000) browsers.delete(browsers.keys().next().value!);
};
/** Umami reads the system from the browser's name, and drops what looks like a script. */
const PLATFORM: Record<string, string> = { win32: "Windows NT 10.0; Win64; x64", darwin: "Macintosh; Intel Mac OS X 10_15_7", linux: "X11; Linux x86_64" };
const deviceUa = (os?: string) => `Mozilla/5.0 (${PLATFORM[os ?? ""] ?? PLATFORM.linux}) Doroko/${DAEMON_VERSION}`;

const queue: Event[] = [];
let running = false, complained = false;
function record(e: Event) {
  if (!config.umami || queue.length >= MAX_WAITING) return;
  queue.push(e);
  if (running) return;
  running = true;
  // a moment later: someone who just signed in has said by then which browser that was
  setTimeout(() => void drain(), config.umami.waitMs ?? WAIT_MS).unref();
}
async function drain() {
  try { for (let e = queue.shift(); e; e = queue.shift()) await deliver(e); } finally { running = false; } // one at a time: the first makes the session
}
async function deliver(e: Event) {
  const u = config.umami!;
  try {
    const r = await fetch(u.url + "/api/send", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000), headers: { "content-type": "application/json", "user-agent": deviceUa() },
      body: JSON.stringify({ type: "event", payload: {
        website: u.website, id: whoIs(e.user), hostname: config.publicUrl.hostname, url: e.url, ip: e.ip, userAgent: e.ua || (!e.os && browsers.get(e.user)) || deviceUa(e.os),
        ...(e.title ? { title: e.title } : {}), ...(e.name ? { name: e.name } : {}), ...(e.data ? { data: e.data } : {}),
        ...(e.screen ? { screen: e.screen } : {}), ...(e.language ? { language: e.language } : {}),
      } }),
    });
    const said = await r.text();
    if (!r.ok || said.includes("boop")) throw new Error(r.ok ? "taken for a bot" : `answered ${r.status}`);
    complained = false;
  } catch (x) {
    if (!complained) slog("usage_statistics_failed", { reason: x instanceof Error ? x.message : String(x) }); // once, not for every event
    complained = true;
  }
}

export function sawActivity(user: string, event: string, ip: string) {
  const name = Object.hasOwn(ACTIVITY, event) ? ACTIVITY[event] : undefined;
  if (name) record({ user, ip, name, url: "/server" });
}
const connectedOn = new Map<string, string>();
/** Devices reconnect often; each is counted once a day. */
export function sawDevice(user: string, device: string, ip: string, about: { os: string; arch: string; version: string }) {
  if (!config.umami) return;
  const day = new Date().toISOString().slice(0, 10);
  if (connectedOn.get(device) === day) return;
  connectedOn.set(device, day);
  record({ user, ip, name: "Device connected", url: "/server", os: about.os, data: { system: `${about.os}/${about.arch}`, version: about.version } });
}

export async function handleUsage(req: Request, user: string, ip: string): Promise<Response> {
  const u = config.umami;
  if (req.method === "GET") return json(u ? { on: true, host: new URL(u.url).host, as: whoIs(user) } : { on: false });
  if (!u) return json({ on: false });
  if (!hit(`usage:${user}`, 60, 60_000)) return err(429, "slow down");
  const b = await readJson(req), used = parseUsed(b?.events);
  if (!used) return err(400, "invalid request");
  const about = {
    user, ip, ua: (req.headers.get("user-agent") ?? "").slice(0, 200),
    ...(typeof b.screen === "string" && /^\d{2,5}x\d{2,5}$/.test(b.screen) ? { screen: b.screen } : {}),
    ...(typeof b.language === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(b.language) ? { language: b.language } : {}),
  };
  for (const e of used as Used[]) {
    if ("page" in e) record({ ...about, url: e.page, title: PAGES[e.page] });
    else record({ ...about, url: "/server", name: FEATURES[e.did]!, ...(e.agent ? { data: { agent: e.agent } } : {}) });
  }
  return json({ on: true });
}
