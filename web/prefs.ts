import { useEffect, useState } from "preact/hooks";

/** A boolean preference remembered in this browser only (localStorage may be unavailable: then it just isn't remembered). */
export function useFlag(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const read = () => { try { const v = localStorage.getItem("doroko:" + key); return v === null ? initial : v === "1"; } catch { return initial; } };
  const [value, set] = useState<boolean>(read);
  return [value, (v: boolean) => { set(v); try { localStorage.setItem("doroko:" + key, v ? "1" : "0"); } catch {} }];
}

/** Soft-wrap long lines in the code and diff viewers. On by default on narrow screens, where sideways scrolling is painful. */
export const useWrap = () => useFlag("wrap", typeof matchMedia === "function" && matchMedia("(max-width: 700px)").matches);

/** Hybrid ML-KEM-768 + X25519 end-to-end encryption for dashboard conversations and WebSocket traffic. */
export const PQ_E2E_KEY = "doroko:pq-e2e";
export const pqE2eOn = (): boolean => { try { return localStorage.getItem(PQ_E2E_KEY) === "1"; } catch { return false; } };
export function setPqE2e(on: boolean) {
  try { localStorage.setItem(PQ_E2E_KEY, on ? "1" : "0"); } catch {}
  window.dispatchEvent(new Event("doroko:pq-e2e"));
}

/**
 * Put where you are in the browser tab's title ("demo-app · Files · Doroko") so several open tabs can be told apart; restores the plain
 * title when the page goes away. A leading "● " (set when an agent finishes in the background) is kept out of the way.
 */
export function usePageTitle(...parts: (string | undefined | null | false)[]) {
  const text = parts.filter(Boolean).join(" · ");
  useEffect(() => {
    const marked = /^● /.test(document.title);
    document.title = (marked ? "● " : "") + (text ? text + " · Doroko" : "Doroko");
    return () => { document.title = "Doroko"; };
  }, [text]);
}

const FLAG = "notify";
const read = () => { try { return localStorage.getItem("doroko-pref-" + FLAG) === "1"; } catch { return false; } };

/** Can this browser show notifications at all, and has the person allowed them? */
export const notificationState = (): "unsupported" | "granted" | "denied" | "default" =>
  typeof Notification === "undefined" ? "unsupported" : Notification.permission;

/**
 * Ask the browser's permission (must be called from a click) and remember the choice. Returns whether notifications are now on.
 * Notifications only work while Doroko is open in some tab or window: there is no push service behind this.
 */
export async function enableNotifications(): Promise<boolean> {
  if (typeof Notification === "undefined") return false;
  const perm = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
  const on = perm === "granted";
  try { localStorage.setItem("doroko-pref-" + FLAG, on ? "1" : "0"); } catch { /* not remembered */ }
  return on;
}
export function disableNotifications() { try { localStorage.setItem("doroko-pref-" + FLAG, "0"); } catch { /* not remembered */ } }
export const notificationsOn = () => read() && notificationState() === "granted";

/** "Agent finished" from the background. The text is deliberately generic: nothing from the conversation appears on a lock screen. */
export function notifyAgentDone(where: string) {
  if (!notificationsOn()) return;
  try { const n = new Notification("Agent finished", { body: where ? `A reply is ready in ${where}.` : "A reply is ready.", tag: "doroko-agent" }); n.onclick = () => { window.focus(); n.close(); }; } catch { /* some browsers only allow this from a service worker */ }
}

let focusUsers = 0;
/** While mounted, phones give this view the whole screen: the app's bottom bar and the workspace header step aside (styles: .focus-view). The view must offer its own way back. */
export function useFocusView() {
  useEffect(() => {
    const html = document.documentElement, vv = window.visualViewport;
    focusUsers++; html.classList.add("focus-view");
    // iOS lays its keyboard over the page instead of shrinking it, and scrolls the page to reach the field. Follow the part that is really visible.
    const fit = () => {
      if (!vv || vv.scale > 1.01) return; // zoomed in: leave the page alone
      const covered = innerHeight - vv.height > 80;
      if (covered) { html.style.setProperty("--view-h", `${Math.round(vv.height)}px`); if (vv.offsetTop > 0) scrollTo(0, 0); } else html.style.removeProperty("--view-h");
      html.classList.toggle("keyboard", covered);
    };
    vv?.addEventListener("resize", fit); vv?.addEventListener("scroll", fit);
    return () => {
      vv?.removeEventListener("resize", fit); vv?.removeEventListener("scroll", fit);
      if (--focusUsers === 0) { html.classList.remove("focus-view", "keyboard"); html.style.removeProperty("--view-h"); }
    };
  }, []);
}
