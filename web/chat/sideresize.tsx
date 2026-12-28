import { useLayoutEffect, useRef, useState } from "preact/hooks";

const KEY = "doroko:chatSideW", MIN = 240, MAX = 640;
const fit = (w: number) => Math.round(Math.max(MIN, Math.min(MAX, innerWidth / 2, w)));

/** The right border of the chat list: drag it (or use the arrow keys) to resize; double-click puts it back. Remembered in this browser. */
export function SideResizer() {
  const ref = useRef<HTMLDivElement>(null), [drag, setDrag] = useState(false);
  const show = (w: number | null) => {
    const view = ref.current?.closest<HTMLElement>(".agentview");
    if (w === null) view?.style.removeProperty("--side-w"); else view?.style.setProperty("--side-w", w + "px");
  };
  const keep = (w: number | null) => { show(w); try { if (w === null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, String(w)); } catch { /* private mode */ } };
  const width = () => ref.current!.parentElement!.getBoundingClientRect().width;
  useLayoutEffect(() => {
    try { const w = Number(localStorage.getItem(KEY)); if (w >= MIN && w <= MAX) show(w); } catch { /* private mode */ }
  }, []);
  const down = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement, from = e.clientX, start = width();
    let w = start;
    el.setPointerCapture(e.pointerId); setDrag(true);
    const move = (m: PointerEvent) => { w = fit(start + m.clientX - from); show(w); };
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up); setDrag(false); if (w !== start) keep(w); };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
  };
  const key = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault(); keep(fit(width() + (e.key === "ArrowRight" ? 32 : -32)));
  };
  return <div ref={ref} class={"side-resize" + (drag ? " dragging" : "")} role="separator" aria-orientation="vertical" aria-label="Resize the chat list" tabIndex={0}
    title="Drag to resize · double-click to reset" onPointerDown={down} onKeyDown={key} onDblClick={() => keep(null)} />;
}
