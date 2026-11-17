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
