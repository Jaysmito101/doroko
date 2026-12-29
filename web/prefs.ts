import { BASE } from "./build.ts";
import { useEffect, useState } from "preact/hooks";

/** A boolean preference remembered in this browser only (localStorage may be unavailable: then it just isn't remembered). */
export function useFlag(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const read = () => { try { const v = localStorage.getItem("doroko:" + key); return v === null ? initial : v === "1"; } catch { return initial; } };
  const [value, set] = useState<boolean>(read);
  return [value, (v: boolean) => { set(v); try { localStorage.setItem("doroko:" + key, v ? "1" : "0"); } catch {} }];
}

/** Soft-wrap long lines in the code and diff viewers. On by default on narrow screens, where sideways scrolling is painful. */
export const useWrap = () => useFlag("wrap", typeof matchMedia === "function" && matchMedia("(max-width: 700px)").matches);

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
 * These come from an open tab. Alerts while Doroko is closed are a choice of their own (web/alerts.ts).
 */
export async function enableNotifications(): Promise<boolean> {
  if (notificationState() === "unsupported") return false;
  try {
    const perm = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    if (perm !== "granted") return false;
    localStorage.setItem("doroko-pref-" + FLAG, "1");
    return read();
  } catch { return false; }
}

export function notificationHelp() {
  if (!window.isSecureContext) return "Open Doroko over HTTPS to enable notifications.";
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (ios && !matchMedia("(display-mode: standalone)").matches && !(navigator as Navigator & { standalone?: boolean }).standalone)
    return "In Safari, tap Share → Add to Home Screen. Open Doroko from that icon and enable notifications there.";
  switch (notificationState()) {
    case "denied": return "Allow notifications for Doroko in your browser’s site settings and your device’s notification settings.";
    case "unsupported": return "Open Doroko in a browser that supports notifications.";
    case "granted": return "Allow site storage so Doroko can save your notification preference.";
    default: return "Permission is still pending. Try again and choose Allow, or check notification permissions in site settings.";
  }
}

export function disableNotifications() { try { localStorage.setItem("doroko-pref-" + FLAG, "0"); } catch { /* not remembered */ } }
export const notificationsOn = () => read() && notificationState() === "granted";

/** A quick reply came while this tab was in the background. Longer ones the device announces itself (daemon/notices.ts replyNotice). */
export function notifyAgentDone(n: { title: string; body: string; tag: string; hash: string }) {
  if (notificationsOn()) void showBrowserNotification(n.title, n.body, n.tag, n.hash);
}

export async function showBrowserNotification(title: string, body: string, tag: string, hash = location.hash) {
  try {
    const registration = await navigator.serviceWorker?.getRegistration(BASE);
    if (registration?.active && registration.showNotification) {
      await registration.showNotification(title, { body, tag, icon: BASE + "icon-192.png", data: { hash }, renotify: true } as NotificationOptions);
      return;
    }
  } catch (error) { console.warn("Service worker notification failed", error); }
  try {
    const n = new Notification(title, { body, tag });
    n.onclick = () => { window.focus(); location.hash = hash; n.close(); };
  } catch (error) { console.warn("Browser notification failed", error); }
}

let focusUsers = 0;
/** While mounted, phones give this view the whole screen: the app's bottom bar and the workspace header step aside (styles: .focus-view). The view must offer its own way back. */
export function useFocusView(active = true) {
  useEffect(() => {
    if (!active) return;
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
  }, [active]);
}
