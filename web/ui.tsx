import type { ComponentChildren } from "preact";
import { useEffect } from "preact/hooks";
import { back } from "./router.ts";

export function Header({ title, sub, onBack, showBack, children }: {
  title: string; sub?: string; onBack?: () => void; showBack?: boolean; children?: ComponentChildren;
}) {
  return (
    <header class="top">
      {(showBack || onBack) && <button class="icon" aria-label="Back" onClick={onBack ?? back}>‹</button>}
      <div class="titles">
        <h1>{title}</h1>
        {sub && <div class="mute sub">{sub}</div>}
      </div>
      <div class="actions">{children}</div>
    </header>
  );
}

export const Spinner = () => <p class="mute pad">Loading…</p>;
export const ErrorBox = ({ msg, retry }: { msg: string; retry?: () => void }) => (
  <div class="card errbox" role="alert">
    <div>{msg}</div>
    {retry && <button class="sm" onClick={retry}>Retry</button>}
  </div>
);

/** Bottom sheet on phones, centered dialog on desktop. Closes on Escape / backdrop tap. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ComponentChildren }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, []);
  return (
    <div class="backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="sheet" role="dialog" aria-modal="true" aria-label={title}>
        <div class="sheethead"><strong>{title}</strong><button class="sm" onClick={onClose}>Close</button></div>
        <div class="sheetbody">{children}</div>
      </div>
    </div>
  );
}

export const Dot = ({ on }: { on: boolean }) => <span class={"dot" + (on ? " on" : "")} aria-label={on ? "online" : "offline"} />;
