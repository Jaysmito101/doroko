import { siteUrl } from "../shared/setup.ts";
import { PUBLIC_RELAYS } from "../shared/meet.ts";
import type { Umami } from "../shared/usage.ts";

/**
 * How this copy of the web app was built (scripts/build-web.ts). The usual one is served by a Doroko server. The static one is only files, on
 * any web host such as GitHub Pages: it has no server to sign in to, finds devices through relays alone, and keeps everything in this browser.
 */
declare const DOROKO_STATIC: boolean | undefined, DOROKO_RELEASES: string | undefined, DOROKO_PUBLIC_RELAYS: string[] | undefined, DOROKO_UMAMI: Umami | undefined;
export const STATIC = typeof DOROKO_STATIC === "boolean" && DOROKO_STATIC;
/** The copy a device serves to its own browsers (daemon/localsite.ts) says in its page where that device gets Doroko from. */
const told = (name: string) => STATIC && typeof document !== "undefined" ? siteUrl(document.querySelector<HTMLMetaElement>(`meta[name="doroko-${name}"]`)?.content) : undefined;
/** The releases page devices without a server update from ("https://github.com/owner/repo/releases"), or "". */
export const RELEASES = (typeof DOROKO_RELEASES === "string" && DOROKO_RELEASES) || told("releases") || "";
/** Where the static version counts its use, if whoever built it wants that. With a server, the server does (server/usage.ts). */
export const UMAMI = STATIC && typeof DOROKO_UMAMI === "object" ? DOROKO_UMAMI : undefined;
/** The relays a browser starts with, before it has heard its owner's own list. */
export const FIRST_RELAYS: string[] = typeof DOROKO_PUBLIC_RELAYS === "object" ? DOROKO_PUBLIC_RELAYS : PUBLIC_RELAYS;

/** The folder this app is in: "/" on a server of its own, "/doroko/" on a project page. */
export const BASE = (() => { try { return new URL("./", location.href).pathname; } catch { return "/"; } })();
/** The page a widget runs in (server/widgetframe.ts): the server answers with it, a page host has it as a file. */
export const WIDGET_FRAME = BASE + (STATIC ? "widget-frame.html" : "widget-frame"), VISUAL_FRAME = STATIC ? BASE + "visual-frame.html" : WIDGET_FRAME + "?visual=1";
/** Where the app is, for other devices: never the copy a device serves, which only that device can open. */
export const appAddress = () => { const site = told("site"); return site ? site + "/" : location.origin + BASE; };
