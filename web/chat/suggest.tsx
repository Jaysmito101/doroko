import { useEffect, useRef } from "preact/hooks";
import { Icon, type IconName } from "../icons.tsx";

export type Suggestion = { id: string; label: string; hint?: string; icon?: IconName; filePath?: string; /** Stable recipient ID for a person suggestion; `id` remains the visible @handle. */ personId?: string };

/**
 * The popup list under (or above) a text field: pick with arrow keys + Enter/Tab, a tap or click. It holds no state of its own;
 * the owner keeps the active index and handles keys through `suggestKey`, so any input (the composer now, others later) can use it.
 */
export function SuggestList({ id, items, active, onPick, onHover, empty, above }: {
  id: string; items: Suggestion[]; active: number; onPick: (s: Suggestion) => void; onHover?: (i: number) => void; empty?: string; above?: boolean;
}) {
  const ul = useRef<HTMLUListElement>(null);
  useEffect(() => { (ul.current?.children[active] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" }); }, [active, items]);
  return (
    <div class={"suggest" + (above ? " above" : "")}>
      <ul ref={ul} id={id} role="listbox" aria-label="Suggestions">
        {items.map((s, i) => (
          <li key={s.personId ?? s.id} id={`${id}-${i}`} role="option" aria-selected={i === active} class={"suggest-opt" + (i === active ? " active" : "")}
            onPointerDown={(e) => { e.preventDefault(); onPick(s); }} onPointerMove={() => onHover?.(i)}>
            {s.icon && <Icon name={s.icon} size={14} class="faint" />}
            <span class="truncate">{s.label}</span>
            {s.hint && <span class="faint xs truncate suggest-hint">{s.hint}</span>}
          </li>
        ))}
        {items.length === 0 && empty && <li class="suggest-empty faint small">{empty}</li>}
      </ul>
    </div>
  );
}

/** Arrow / Enter / Tab / Escape handling for a SuggestList. Returns true when the key was used. */
export function suggestKey(e: KeyboardEvent, o: { count: number; active: number; setActive: (i: number) => void; pick: () => void; close: () => void }): boolean {
  if (o.count === 0) return false;
  if (e.key === "ArrowDown") { e.preventDefault(); o.setActive((o.active + 1) % o.count); return true; }
  if (e.key === "ArrowUp") { e.preventDefault(); o.setActive((o.active - 1 + o.count) % o.count); return true; }
  if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); o.pick(); return true; }
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); o.close(); return true; }
  return false;
}
