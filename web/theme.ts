// Theme preference: "system" follows the OS; "light"/"dark" override via <html data-theme>. Stored per browser only.
export type Theme = "system" | "light" | "dark";
const KEY = "doroko:theme";

export function getTheme(): Theme {
  try { const v = localStorage.getItem(KEY); if (v === "light" || v === "dark") return v; } catch {}
  return "system";
}

export function setTheme(t: Theme) {
  try { if (t === "system") localStorage.removeItem(KEY); else localStorage.setItem(KEY, t); } catch {}
  applyTheme();
}

export function applyTheme() {
  const t = getTheme();
  if (t === "system") document.documentElement.removeAttribute("data-theme"); else document.documentElement.setAttribute("data-theme", t);
}

/** Animations across the app (styles/effects.css), on unless switched off in this browser. The device's own "reduce motion" always wins. */
export const getEffects = () => { try { return localStorage.getItem("doroko:effects") !== "0"; } catch { return true; } };
const showEffects = (on: boolean) => document.documentElement.classList.toggle("fx", on);
export function setEffects(on: boolean) {
  try { localStorage.setItem("doroko:effects", on ? "1" : "0"); } catch { /* not remembered */ }
  showEffects(on);
}
/** Whether anything moves right now: switched on, and the device does not ask for less motion. */
export const effectsShown = () => document.documentElement.classList.contains("fx") && !matchMedia("(prefers-reduced-motion: reduce)").matches;
if (typeof document !== "undefined") showEffects(getEffects());
