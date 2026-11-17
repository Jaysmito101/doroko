// Doroko component library. Pages compose these; they never hand-roll buttons, cards, badges or inputs.
import { Component, Fragment, type ComponentChildren, type JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon, type IconName } from "./icons.tsx";
import { back } from "./router.ts";

export type Tone = "neutral" | "ok" | "warn" | "danger" | "accent";
const cx = (...p: (string | false | undefined | null)[]) => p.filter(Boolean).join(" ");

// ---------------- actions ----------------
type BtnProps = Omit<JSX.IntrinsicElements["button"], "size"> & {
  primary?: boolean; danger?: boolean; ghost?: boolean; link?: boolean; sm?: boolean; block?: boolean; icon?: IconName;
};
export function Button({ primary, danger, ghost, link, sm, block, icon, class: cls, children, ...rest }: BtnProps) {
  return (
    <button type="button" {...rest}
      class={cx("btn", primary && "btn-primary", danger && "btn-danger", ghost && "btn-ghost", link && "btn-link", sm && "btn-sm", block && "btn-block", cls as string)}>
      {icon && <Icon name={icon} size={sm ? 15 : 16} />}{children}
    </button>
  );
}

export function IconButton({ icon, label, class: cls, ...rest }: Omit<JSX.IntrinsicElements["button"], "size"> & { icon: IconName; label: string }) {
  return <button type="button" aria-label={label} title={label} {...rest} class={cx("btn btn-ghost btn-icon", cls as string)}><Icon name={icon} size={18} /></button>;
}

export function LinkButton({ block, children, ...rest }: JSX.IntrinsicElements["a"] & { block?: boolean }) {
  return <a {...rest} class={cx("btn", block && "btn-block")}>{children}</a>;
}

// ---------------- surfaces ----------------
export function Card({ tap, class: cls, children, ...rest }: JSX.IntrinsicElements["div"] & { tap?: boolean }) {
  return <div {...rest} class={cx("card", tap && "card-tap", cls as string)}>{children}</div>;
}

export function Section({ title, action, children }: { title: string; action?: ComponentChildren; children: ComponentChildren }) {
  return (
    <section class="section">
      <div class="section-head"><h2 class="eyebrow">{title}</h2>{action}</div>
      {children}
    </section>
  );
}

export function Badge({ tone = "neutral", mono, class: cls, children }: { tone?: Tone; mono?: boolean; class?: string; children: ComponentChildren }) {
  return <span class={cx("badge", tone !== "neutral" && `badge-${tone}`, mono && "badge-mono", cls)}>{children}</span>;
}

export const Dot = ({ on }: { on: boolean }) => <span class={cx("dot", on && "dot-on")} role="img" aria-label={on ? "online" : "offline"} />;

export function Notice({ tone = "neutral", action, children }: { tone?: Tone; action?: ComponentChildren; children: ComponentChildren }) {
  return <div class={cx("notice", tone !== "neutral" && `notice-${tone}`)} role={tone === "danger" ? "alert" : "status"}><div>{children}</div>{action}</div>;
}

export function Empty({ icon, title, children }: { icon: IconName; title: string; children?: ComponentChildren }) {
  return <div class="empty"><Icon name={icon} size={28} /><div class="empty-title">{title}</div>{children}</div>;
}

export const Spinner = () => <p class="loading" role="status">Loading…</p>;
export const ErrorBox = ({ msg, retry }: { msg: string; retry?: () => void }) => (
  <Notice tone="danger" action={retry && <Button sm onClick={retry}>Retry</Button>}>{msg}</Notice>
);

// ---------------- disclosure / stats ----------------
/** Collapsible block (native <details>): keeps screens compact and expands on demand. Children mount only when open. */
export function Disclosure({ title, icon, meta, defaultOpen, flat, children }: {
  title: ComponentChildren; icon?: IconName; meta?: ComponentChildren; defaultOpen?: boolean; flat?: boolean; children: ComponentChildren;
}) {
  const [open, setOpen] = useState(!!defaultOpen);
  return (
    <details class={cx("disc", flat && "disc-flat")} open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <span class="disc-title">{icon && <Icon name={icon} size={16} />}{title}</span>
        <span class="disc-meta">{meta}<Icon name="chevron-right" size={16} class="disc-chev" /></span>
      </summary>
      {open && <div class="disc-body">{children}</div>}
    </details>
  );
}

export function Stat({ label, children }: { label: string; children: ComponentChildren }) {
  return <div class="stat"><div class="stat-label">{label}</div><div class="stat-value">{children}</div></div>;
}
export const Stats = ({ children }: { children: ComponentChildren }) => <div class="stats">{children}</div>;

// ---------------- lists ----------------
export function List({ children }: { children: ComponentChildren }) { return <div class="list">{children}</div>; }

type ItemProps = { href?: string; onClick?: () => void; selected?: boolean; col?: boolean; disabled?: boolean; children: ComponentChildren };
/** A row in a List: link when `href`, button when `onClick`, plain row otherwise. */
export function Item({ href, onClick, selected, col, disabled, children }: ItemProps) {
  const c = cx("item", col && "item-col", selected && "sel");
  if (href) return <a class={c} href={href} aria-current={selected ? "true" : undefined}>{children}</a>;
  if (onClick) return <button type="button" class={c} onClick={onClick} disabled={disabled} aria-current={selected ? "true" : undefined}>{children}</button>;
  return <div class={c}>{children}</div>;
}

// ---------------- forms ----------------
export function Field({ label, id, hint, children }: { label: string; id?: string; hint?: string; children: ComponentChildren }) {
  return <div class="field"><label for={id}>{label}</label>{children}{hint && <div class="hint">{hint}</div>}</div>;
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string }) {
  return (
    <div class="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => <button type="button" key={v} aria-pressed={value === v} onClick={() => onChange(v)}>{text}</button>)}
    </div>
  );
}

// ---------------- navigation / overlays ----------------
export function Header({ title, sub, onBack, showBack, children }: {
  title: string; sub?: string; onBack?: () => void; showBack?: boolean; children?: ComponentChildren;
}) {
  return (
    <header class="top">
      {(showBack || onBack) && <IconButton class="back" icon="chevron-left" label="Back" onClick={onBack ?? back} />}
      <div class="top-titles">
        <h1 class="top-title">{title}</h1>
        {sub && <div class="top-sub">{sub}</div>}
      </div>
      <div class="top-actions">{children}</div>
    </header>
  );
}

export function Tabs({ items, current }: { items: { id: string; label: string; href: string; count?: number }[]; current: string }) {
  return (
    <nav class="tabs tabs-sticky" role="tablist">
      {items.map((t) => (
        <a role="tab" key={t.id} class="tab" aria-selected={current === t.id} href={t.href}>
          {t.label}{t.count ? <span class="count">{t.count}</span> : null}
        </a>
      ))}
    </nav>
  );
}

/** Bottom sheet on phones, centered dialog on desktop. Closes on Escape / backdrop tap. */
export function Sheet({ title, onClose, children, large, scrollable }: { title: string; onClose: () => void; children: ComponentChildren; large?: boolean; scrollable?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current!;
    const opener = document.activeElement as HTMLElement | null;
    const focusables = () => [...el.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null);
    // Start inside the dialog (on the container itself, so phones don't pop the on-screen keyboard open)
    el.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") return onClose();
      if (e.key !== "Tab") return;
      const f = focusables();                     // keep Tab/Shift+Tab cycling inside the dialog
      if (!f.length) { e.preventDefault(); return; }
      const first = f[0]!, last = f[f.length - 1]!;
      if (e.shiftKey && (document.activeElement === first || document.activeElement === el)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", key);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";      // the page behind must not scroll (phones)
    return () => {
      document.removeEventListener("keydown", key);
      document.body.style.overflow = overflow;
      if (opener?.isConnected) opener.focus({ preventScroll: true }); // hand focus back to whatever opened the dialog
    };
  }, []);
  return (
    <div class="backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class={cx("sheet", large && "sheet-lg", scrollable && "sheet-scrollable")} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={box}>
        <div class="sheet-head"><span>{title}</span><IconButton icon="x" label="Close" onClick={onClose} /></div>
        <div class="sheet-body">{children}</div>
      </div>
    </div>
  );
}

/** Shows a path as `name  dir/` so the part you care about leads. */
export function FilePath({ path }: { path: string }) {
  const i = path.lastIndexOf("/");
  return <span class="fpath"><span class="fname">{path.slice(i + 1)}</span>{i > 0 && <span class="fdir">{path.slice(0, i)}</span>}</span>;
}

/**
 * Keeps a rendering crash inside one screen: the navigation stays usable and the user gets a message and a way out instead of
 * a blank page. `reset` should change whenever the route changes: that clears a shown error. "Try again" remounts the children
 * (fresh state), so a crash caused by stale state is not simply replayed.
 */
export class ErrorBoundary extends Component<{ children?: ComponentChildren; reset?: string }, { err: Error | null; attempt: number }> {
  override state = { err: null as Error | null, attempt: 0 };
  static override getDerivedStateFromError(err: Error) { return { err }; }
  override componentDidCatch(err: Error) { this.setState({ err }); }
  override componentDidUpdate(prev: { reset?: string }) {
    if (this.state.err && prev.reset !== this.props.reset) this.setState({ err: null, attempt: this.state.attempt + 1 });
  }
  override render() {
    const { err, attempt } = this.state;
    if (!err) return <Fragment key={attempt}>{this.props.children}</Fragment>;
    return (
      <div class="page">
        <Notice tone="danger" action={<Button sm onClick={() => location.reload()}>Reload</Button>}>
          Something went wrong while showing this screen.
          <div class="faint xs mono">{String(err.message || err).slice(0, 160)}</div>
        </Notice>
        <div><Button onClick={() => this.setState({ err: null, attempt: attempt + 1 })}>Try again</Button></div>
      </div>
    );
  }
}

/**
 * A select you can search: type to filter, arrow keys + Enter to choose, Escape to close. Pure UI (no data of its own), so it works
 * the same for a handful of options or hundreds of models.
 */
export function SearchSelect({ id, value, options, onChange, disabled, placeholder = "Search…" }: {
  id: string; value: string; options: { id: string; label: string }[]; onChange: (id: string) => void; disabled?: boolean; placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const needle = q.trim().toLowerCase();
  const shown = needle ? options.filter((o) => o.label.toLowerCase().includes(needle) || o.id.toLowerCase().includes(needle)) : options;
  const current = options.find((o) => o.id === value);

  const close = (refocus = true) => { setOpen(false); setQ(""); if (refocus) root.current?.querySelector<HTMLButtonElement>("button.ss-btn")?.focus(); };
  const choose = (o: { id: string }) => { onChange(o.id); close(); };
  useEffect(() => { if (open) { setAt(Math.max(0, options.findIndex((o) => o.id === value))); input.current?.focus(); } }, [open]);
  useEffect(() => { setAt(0); }, [q]);
  useEffect(() => { list.current?.children[at]?.scrollIntoView({ block: "nearest" }); }, [at, open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!root.current?.contains(e.target as Node)) close(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const key = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setAt((i) => Math.min(shown.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setAt((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); if (shown[at]) choose(shown[at]!); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === "Tab") close(false);
  };
  return (
    <div class="ss" ref={root}>
      <button type="button" id={id} class="ss-btn" disabled={disabled} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="truncate">{current?.label ?? value}</span><Icon name="chevron-down" size={16} />
      </button>
      {open && (
        <div class="ss-pop">
          <input ref={input} type="text" class="ss-input" role="combobox" aria-expanded="true" aria-controls={id + "-list"} aria-autocomplete="list"
            aria-activedescendant={shown[at] ? `${id}-o${at}` : undefined} aria-label="Search options" placeholder={placeholder} value={q}
            autocapitalize="none" autocorrect="off" spellcheck={false} onInput={(e) => setQ((e.target as HTMLInputElement).value)} onKeyDown={key} />
          <ul class="ss-list" id={id + "-list"} role="listbox" ref={list}>
            {shown.map((o, i) => (
              <li key={o.id} id={`${id}-o${i}`} role="option" aria-selected={o.id === value} class={"ss-opt" + (i === at ? " active" : "")}
                onPointerMove={() => i !== at && setAt(i)} onClick={() => choose(o)}>
                <span class="truncate">{o.label}</span>{o.id === value && <Icon name="check" size={14} />}
              </li>
            ))}
            {shown.length === 0 && <li class="ss-empty faint small">No match for “{q.trim()}”.</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
