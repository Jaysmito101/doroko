import type { ComponentChildren } from "preact";
import { createPortal } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import { useBackCloses } from "./gestures.ts";
import { Icon, type IconName } from "./icons.tsx";
import { IconButton, Sheet } from "./ui.tsx";

export type MenuItem = { icon: IconName; label: string; hint?: string; danger?: boolean; onClick: () => void };
const phone = () => matchMedia("(max-width: 899px)").matches;

/**
 * A button that opens a list of actions: a small popover at the button on wide screens, a bottom sheet on phones. Falsy items are left out,
 * so callers can write conditions inline. The popover is position: fixed (never clipped by a scrolling list) and closes on Escape, a click
 * elsewhere, or scrolling away. Arrow keys move, Home and End jump.
 */
export function Menu({ label, title, items, icon = "more", class: cls, face, note, start }: { label: string; title: string; items: (MenuItem | false | null | undefined)[]; icon?: IconName; class?: string; /** Shown as the button, in place of the icon. */ face?: ComponentChildren; /** A line above the entries. */ note?: string; /** Opens to the right of where the button begins: for one at the left edge of what it is about. */ start?: boolean }) {
  const [open, setOpen] = useState<"" | "pop" | "sheet">("");
  const [pos, setPos] = useState<Record<string, string>>({});
  const root = useRef<HTMLSpanElement>(null), pop = useRef<HTMLDivElement>(null);
  const shown = items.filter((i): i is MenuItem => !!i);
  const show = () => {
    if (open) return setOpen("");
    if (phone()) return setOpen("sheet");
    const r = root.current!.getBoundingClientRect(), up = innerHeight - r.bottom < shown.length * 36 + (note ? 56 : 24) && r.top > innerHeight / 2;
    const px = (n: number) => `${Math.round(n)}px`;
    setPos({ ...(up ? { bottom: px(innerHeight - r.top + 4) } : { top: px(r.bottom + 4) }), ...(!start && r.right > 260 ? { right: px(innerWidth - r.right) } : { left: px(Math.max(8, Math.min(r.left, innerWidth - 308))) }) });
    setOpen("pop");
  };
  const close = () => { setOpen(""); root.current?.querySelector("button")?.focus({ preventScroll: true }); };
  useBackCloses(close, open === "pop");
  useEffect(() => {
    if (open !== "pop") return;
    const buttons = () => [...pop.current!.querySelectorAll<HTMLButtonElement>("button")];
    buttons()[0]?.focus({ preventScroll: true });
    const away = (e: Event) => { if (!root.current?.contains(e.target as Node)) setOpen(""); };
    const gone = (e: Event) => { if (e.type === "resize" || (e.target as Node).contains(root.current)) setOpen(""); }; // a chat that scrolls on beside it does not matter
    const key = (e: KeyboardEvent) => {
      const l = buttons(), i = l.indexOf(document.activeElement as HTMLButtonElement);
      const to = e.key === "ArrowDown" ? (i + 1) % l.length : e.key === "ArrowUp" ? (i - 1 + l.length) % l.length : e.key === "Home" ? 0 : e.key === "End" ? l.length - 1 : -1;
      if (to >= 0) { e.preventDefault(); l[to]?.focus(); } else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); e.stopPropagation(); close(); }
    };
    document.addEventListener("pointerdown", away); document.addEventListener("keydown", key, true); addEventListener("scroll", gone, true); addEventListener("resize", gone);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", key, true); removeEventListener("scroll", gone, true); removeEventListener("resize", gone); };
  }, [open]);
  const list = shown.map((i) => (
    <button type="button" role={open === "pop" ? "menuitem" : undefined} class={"menu-item" + (i.danger ? " danger" : "")} key={i.label} onClick={() => { setOpen(""); i.onClick(); }}>
      <Icon name={i.icon} size={16} /><span>{i.label}{i.hint && <small class="faint">{i.hint}</small>}</span>
    </button>
  ));
  return (
    <span class={"menu" + (cls ? " " + cls : "")} ref={root}>
      {face ? <button type="button" class="menu-face" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={!!open} onClick={show}>{face}</button>
        : <IconButton icon={icon} label={label} aria-haspopup="menu" aria-expanded={!!open} onClick={show} />}
      {open === "pop" && <div class="menu-pop" role="menu" aria-label={title} ref={pop} style={pos}>{note && <p class="menu-note">{note}</p>}{list}</div>}
      {/* Not inside its button's place: a header with a blurred background would hold it in. */}
      {open === "sheet" && createPortal(<Sheet title={title} onClose={() => setOpen("")}><div class="menu-list">{note && <p class="menu-note">{note}</p>}{list}</div></Sheet>, document.body)}
    </span>
  );
}
