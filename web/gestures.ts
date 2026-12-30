import { type RefObject } from "preact";
import { useEffect, useRef } from "preact/hooks";

/** The Android back gesture (and button) as the browser hands it to a page. Not in TypeScript's own list yet. */
type Watcher = { onclose: (() => void) | null; destroy: () => void };
const CloseWatcherOf = () => (globalThis as { CloseWatcher?: new () => Watcher }).CloseWatcher;
export const touchFirst = () => matchMedia("(pointer: coarse)").matches;

/**
 * Back closes this (a dialog, a picture, a menu) instead of leaving the page. Only where touch is the main input: on a computer the same
 * signal is the Escape key, which each of these handles itself. A browser without it goes Back a page, as before.
 */
export function useBackCloses(close: () => void, on = true) {
  const latest = useRef(close); latest.current = close;
  useEffect(() => {
    const Watch = CloseWatcherOf();
    if (!on || !Watch || !touchFirst()) return;
    let w: Watcher | undefined, again = 0;
    const watch = () => {
      w = new Watch();
      w.onclose = () => { latest.current(); again = window.setTimeout(watch, 900); }; // one is good for one Back; its owner may keep this open
    };
    watch();
    return () => { clearTimeout(again); w?.destroy(); };
  }, [on]);
}

/** A short tick under the finger, where the phone has one. */
export const tick = () => { try { navigator.vibrate?.(10); } catch { /* not allowed */ } };

/** Follows the finger; `end` gets the way it went and its speed (px per ms), or `null` when the gesture was taken away. */
export type Drag = { move: (by: number) => void; end: (by: number | null, speed: number) => void };
const SLOP = 10;
/** What moves under the finger by itself, or is dragged for its own sake, keeps its gesture. */
function ownGesture(from: Element, within: Element, axis: "x" | "y"): boolean {
  if (from.closest("input, textarea, select, video, canvas, [contenteditable], [data-own-drag]")) return true;
  for (let e: Element | null = from; e && e !== within.parentElement; e = e.parentElement) {
    if (axis === "y") { if (e.scrollTop > 0) return true; continue; }
    if (e.scrollWidth > e.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(e).overflowX)) return true;
  }
  return false;
}

/**
 * One-finger drags along one axis. `start` says what a drag that begins there does, or nothing. Sideways, the element needs
 * `touch-action: pan-y` in its styles, and the listeners never hold up scrolling. Downwards, the drag is taken from the browser.
 */
export function useDrag<T extends HTMLElement>(ref: RefObject<T | null>, axis: "x" | "y", start: (from: Element, sign: 1 | -1) => Drag | null | undefined, on = true) {
  const latest = useRef(start); latest.current = start;
  useEffect(() => {
    const el = ref.current;
    if (!el || !on) return;
    let from: Element | null = null, x = 0, y = 0, drag: Drag | null = null, last = 0, at = 0, speed = 0;
    const drop = () => { const d = drag; drag = null; from = null; d?.end(null, 0); };
    const down = (e: TouchEvent) => {
      if (e.touches.length !== 1 || (visualViewport?.scale ?? 1) > 1.01) return drop();
      from = e.target as Element; x = e.touches[0]!.clientX; y = e.touches[0]!.clientY; speed = 0;
    };
    const move = (e: TouchEvent) => {
      if (!from) return;
      const t = e.touches[0]!, dx = t.clientX - x, dy = t.clientY - y, by = axis === "x" ? dx : dy, off = axis === "x" ? dy : dx;
      if (!drag) {
        if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
        const picked = Math.abs(by) > Math.abs(off) * 1.5 && !document.getSelection()?.toString() && !ownGesture(from, el, axis) ? latest.current(from, by > 0 ? 1 : -1) : null;
        if (!picked) { from = null; return; }
        drag = picked; last = by; at = e.timeStamp;
      }
      if (axis === "y" && e.cancelable) e.preventDefault();
      if (e.timeStamp > at) { speed = speed * .4 + (by - last) / (e.timeStamp - at) * .6; last = by; at = e.timeStamp; }
      drag.move(by);
    };
    const up = (e: TouchEvent) => {
      if (!drag) { from = null; return; }
      const t = e.changedTouches[0]!, d = drag, by = axis === "x" ? t.clientX - x : t.clientY - y;
      drag = null; from = null;
      if (e.cancelable) e.preventDefault(); // no click on what the finger happened to lift from
      d.end(by, e.timeStamp - at > 80 ? 0 : speed);
    };
    el.addEventListener("touchstart", down, { passive: true });
    el.addEventListener("touchmove", move, { passive: axis === "x" });
    el.addEventListener("touchend", up);
    el.addEventListener("touchcancel", drop);
    return () => { el.removeEventListener("touchstart", down); el.removeEventListener("touchmove", move); el.removeEventListener("touchend", up); el.removeEventListener("touchcancel", drop); };
  }, [on]);
}

/** Pull a layer (a sheet, a picture) down to put it away: it follows the finger, and springs back when let go early. */
export function usePullDown<T extends HTMLElement>(ref: RefObject<T | null>, close: () => void) {
  useDrag(ref, "y", (_, sign) => {
    const el = ref.current;
    if (sign < 0 || !el) return null;
    el.style.animation = "none"; el.style.transition = "none";
    return {
      move: (by) => { el.style.transform = `translateY(${Math.max(0, by)}px)`; },
      end: (by, speed) => {
        el.style.transition = "transform .16s ease-out";
        if (by === null || !(by > Math.min(140, el.clientHeight * .35) || speed > .5 && by > 24)) { el.style.transform = ""; return; }
        el.style.transform = "translateY(100%)"; close();
      },
    };
  });
}

/** Swipe right to go back: the open page moves with the finger over the one it goes to (a chat over the list, a side thread over its chat). */
export function useSwipeBack<T extends HTMLElement>(ref: RefObject<T | null>, on: boolean, leave: { page: () => void; layer: () => void }) {
  useDrag(ref, "x", (_, sign) => {
    const view = ref.current, layer = view?.querySelector<HTMLElement>(".thread-panel"), el = layer ?? view?.querySelector<HTMLElement>(".agent-main");
    if (sign < 0 || !view || !el || !matchMedia("(max-width: 899px)").matches) return null;
    if (!layer) view.classList.add("swiping");
    el.style.animation = "none"; el.style.transition = "none"; el.style.boxShadow = "0 0 24px rgb(0 0 0 / .35)";
    const clear = () => { view.classList.remove("swiping"); for (const k of ["animation", "transition", "transform", "boxShadow"] as const) el.style[k] = ""; };
    return {
      move: (by) => { el.style.transform = `translateX(${Math.max(0, by)}px)`; },
      end: (by, speed) => {
        el.style.transition = "transform .16s ease-out";
        if (by === null || !(by > view.clientWidth * .4 || speed > .4 && by > 30)) { el.style.transform = "translateX(0)"; setTimeout(clear, 170); return; }
        el.style.transform = "translateX(100%)";
        setTimeout(() => {
          let done = false; // it stays aside until the page under it is really the one shown
          const settle = () => { if (!done) { done = true; requestAnimationFrame(() => requestAnimationFrame(clear)); } };
          addEventListener("hashchange", settle, { once: true }); setTimeout(settle, 500);
          (layer ? leave.layer : leave.page)();
        }, 160);
      },
    };
  }, on);
}
