import { useEffect, useRef, useState } from "preact/hooks";
import { touchFirst } from "../gestures.ts";

const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Re-reading the markdown of a very long reply many times a second is not worth the battery. */
const MAX_SMOOTH = 12_000, FRAME_MS = 33, PHONE_FRAME_MS = 50;

/**
 * Replies arrive in lumps, a couple a second. While one is `live`, this hands them out a few characters per frame instead, catching up in about
 * a third of a second, so text flows rather than jumps. Text that is already there when the message appears is shown at once, and so is
 * everything when the person prefers less motion or the tab is in the background.
 */
export function useSmoothText(text: string, live: boolean): string {
  const [shown, setShown] = useState(text.length);
  const at = useRef(text.length), target = useRef(text.length);
  target.current = text.length;
  useEffect(() => {
    if (!live || reduced() || text.length > MAX_SMOOTH) { at.current = text.length; setShown(text.length); return; }
    if (at.current >= text.length) return;
    let raf = 0, last = 0;
    const every = touchFirst() ? PHONE_FRAME_MS : FRAME_MS;
    const step = (t: number) => {
      if (t - last >= every) {
        last = t;
        at.current = document.hidden ? target.current : Math.min(target.current, at.current + Math.max(2, Math.ceil((target.current - at.current) / 8)));
        setShown(at.current);
      }
      if (at.current < target.current) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [text, live]);
  return live && shown < text.length ? text.slice(0, shown) : text;
}
