import { useEffect, useState } from "preact/hooks";

export type Route = { parts: string[]; q: URLSearchParams };

function parse(): Route {
  const h = location.hash.replace(/^#\/?/, "");
  const [path = "", query = ""] = h.split("?");
  return { parts: path.split("/").filter(Boolean).map(decodeURIComponent), q: new URLSearchParams(query) };
}

export function useRoute(): Route {
  const [r, setR] = useState(parse);
  useEffect(() => {
    const f = () => setR(parse());
    addEventListener("hashchange", f);
    f(); // the hash may have changed between the first render and now (this listener did not exist yet)
    return () => removeEventListener("hashchange", f);
  }, []);
  return r;
}

export function href(parts: string[], q?: Record<string, string | undefined>): string {
  const qs = q ? new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined) as [string, string][]).toString() : "";
  return "#/" + parts.map(encodeURIComponent).join("/") + (qs ? "?" + qs : "");
}
/** A link to a page of this app, wherever it was written: its address after the "#", or undefined for any other link. */
export function inApp(link: string, page = location.origin + location.pathname): string | undefined {
  return link.startsWith(page + "#/") ? link.slice(page.length) : undefined;
}
/** The conversation such a link leads to, when it asks for nothing else (a message, open threads). */
export function linkedChat(link: string, page?: string): { dev: string; id: string } | undefined {
  const m = /^#\/c\/([^/?]+)\/[^/?]+\/([0-9a-f]{16})$/.exec(inApp(link, page) ?? "");
  try { return m ? { dev: decodeURIComponent(m[1]!), id: m[2]! } : undefined; } catch { return undefined; }
}
export const go = (parts: string[], q?: Record<string, string | undefined>) => { location.hash = href(parts, q); };
export const back = () => history.length > 1 ? history.back() : go([]);

/** A page's own back arrow: to the page above it. A step back when that is where you came from (so Back does not lead in again), else in its place. */
export function up(parts: string[]) {
  const to = new URL(href(parts), location.href).href;
  const nav = (globalThis as { navigation?: { entries: () => { url: string | null }[]; currentEntry: { index: number } | null } }).navigation;
  if (nav?.currentEntry && nav.entries()[nav.currentEntry.index - 1]?.url === to) history.back();
  else location.replace(to);
}

/** The current address with one query value changed (or removed), whatever page it is. */
function withQuery(key: string, value: string | null): string {
  const h = location.hash.replace(/^#\/?/, "");
  const [path = "", query = ""] = h.split("?");
  const q = new URLSearchParams(query);
  if (value === null) q.delete(key); else q.set(key, value);
  const qs = q.toString();
  return "#/" + path + (qs ? "?" + qs : "");
}

/**
 * Open something layered over the page (a side panel) as part of the address, so a reload or a shared link keeps it open.
 * The first open adds a history step, so Back closes it (on a phone it covers the page); switching to another replaces it.
 * `inPlace`: put back what was open here before, without a step of its own (Back then leaves the page, as it would have).
 */
export function openLayer(key: string, value: string, inPlace = false) {
  const to = withQuery(key, value);
  if (to === location.hash) return;
  const had = new URLSearchParams(location.hash.split("?")[1] ?? "").has(key);
  if (had || inPlace) history.replaceState(history.state, "", to);
  else history.pushState({ layer: key, from: location.hash }, "", to);
  dispatchEvent(new HashChangeEvent("hashchange"));
}

/** Close it again: back to the step it was opened from when that is the one before, otherwise drop it from the address in place. */
export function closeLayer(key: string) {
  const to = withQuery(key, null);
  if (to === location.hash) return;
  const s = history.state as { layer?: string; from?: string } | null;
  if (s?.layer === key && s.from === to) { history.back(); return; }
  history.replaceState(history.state, "", to);
  dispatchEvent(new HashChangeEvent("hashchange"));
}
