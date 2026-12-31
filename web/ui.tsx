// Doroko component library. Pages compose these; they never hand-roll buttons, cards, badges or inputs.
import { effectsShown } from "./theme.ts";
import { Component, Fragment, type ComponentChildren, type JSX } from "preact";
import { createPortal } from "preact/compat";
import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import { Icon, type IconName } from "./icons.tsx";
import { back } from "./router.ts";
import { useBackCloses, usePullDown } from "./gestures.ts";
import { matchOptions, matchRanges } from "./selectmatch.ts";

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

export function Segmented<T extends string>({ value, options, onChange, label, disabled }: { value: T; disabled?: boolean; /** Each may carry a count, shown as a badge. */ options: [T, string, number?][]; onChange: (v: T) => void; label: string }) {
  return (
    <div class="seg" role="group" aria-label={label}>
      {options.map(([v, text, n]) => <button type="button" key={v} aria-pressed={value === v} disabled={disabled} onClick={() => onChange(v)}>{text}{!!n && <span class="seg-n">{n > 99 ? "99+" : n}</span>}</button>)}
    </div>
  );
}

// ---------------- navigation / overlays ----------------
const DESK = "(min-width: 900px)";
/** Whether the desktop layout (side rail and top bar) is showing. */
export function useDesktop() {
  const [desk, setDesk] = useState(() => typeof matchMedia === "function" && matchMedia(DESK).matches);
  useEffect(() => { const m = matchMedia(DESK), f = () => setDesk(m.matches); m.addEventListener("change", f); return () => m.removeEventListener("change", f); }, []);
  return desk;
}
/** Where a page header puts its title and buttons on desktop (web/topbar.tsx). Labels already in the breadcrumb are not repeated. */
export const TOPBAR_SLOT = "topbar-page";
const seen = { labels: new Set<string>(), subs: new Set<() => void>() };
/** The top bar reports the labels its breadcrumb shows. */
export function setTopbarLabels(labels: string[]) {
  seen.labels = new Set(labels.map((l) => l.trim().toLowerCase()));
  for (const f of seen.subs) f();
}
function useTopbarLabels() {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); seen.subs.add(f); return () => { seen.subs.delete(f); }; }, []);
  return seen.labels;
}

/** A header that, on desktop, lives in the app's top bar (a chat's title, status and buttons); on phones it stays where it is. */
export function BarHeader({ class: cls, children }: { class: string; children: ComponentChildren }) {
  const desk = useDesktop();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setSlot(desk ? document.getElementById(TOPBAR_SLOT) : null); }, [desk]);
  return slot ? createPortal(<div class={cx(cls, "in-bar")}>{children}</div>, slot) : <header class={cls}>{children}</header>;
}

/**
 * A page's header. On phones it is the bar at the top of the page. On desktop the app's top bar already says where you are, so a page's
 * header hides and its title (when the breadcrumb does not show it) and buttons move into that bar; a pane's header (inside `.viewer`) stays.
 */
export function Header({ title, sub, onBack, showBack, children }: {
  title: string; sub?: string; onBack?: () => void; showBack?: boolean; children?: ComponentChildren;
}) {
  const desk = useDesktop();
  const ref = useRef<HTMLElement>(null);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setSlot(desk && ref.current && !ref.current.closest(".viewer") ? document.getElementById(TOPBAR_SLOT) : null); }, [desk]);
  const named = !useTopbarLabels().has(title.trim().toLowerCase());
  return (
    <>
      <header class="top" ref={ref}>
        {(showBack || onBack) && <IconButton class="back" icon="chevron-left" label="Back" onClick={onBack ?? back} />}
        <div class="top-titles">
          <h1 class="top-title">{title}</h1>
          {sub && <div class="top-sub">{sub}</div>}
        </div>
        {!slot && <div class="top-actions">{children}</div>}
      </header>
      {slot && createPortal(<>
        {named && <span class="topbar-title truncate" title={sub || title}><span class="topbar-sep" aria-hidden="true">/</span>{title}</span>}
        <span class="topbar-fill" />
        <div class="top-actions">{children}</div>
      </>, slot)}
    </>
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

const CLOSE_MS = 150; // as long as fx-gone in styles/effects.css
let dialogs = 0;
/** Bottom sheet on phones, centered dialog on desktop. Closes on Escape / backdrop tap. */
export function Sheet({ title, onClose, children, large, big, scrollable, full, className }: { title: string; onClose: () => void; children: ComponentChildren; large?: boolean; /** Most of the window. */ big?: boolean; scrollable?: boolean; full?: boolean; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);
  const timer = useRef(0), latest = useRef(onClose);
  latest.current = onClose;
  // Closed by the person: the dialog itself plays its way out (styles/effects.css), and only then goes. Closed by its owner, it just goes.
  const close = () => {
    if (timer.current) return;
    if (!effectsShown()) { latest.current(); return; }
    setClosing(true);
    timer.current = window.setTimeout(() => {
      latest.current();
      // Some owners take a moment (they go Back a step). Still here well after that: its owner kept it open, so show it again.
      timer.current = window.setTimeout(() => { timer.current = 0; setClosing(false); if (box.current) box.current.style.transform = ""; }, 500);
    }, CLOSE_MS);
  };
  useBackCloses(close); usePullDown(box, close);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    const el = box.current!;
    const opener = document.activeElement as HTMLElement | null;
    const focusables = () => [...el.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null);
    // Start inside the dialog (on the container itself, so phones don't pop the on-screen keyboard open)
    el.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") return close();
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
    // Styles that depend on it use this class. Never `:has(.backdrop)` on the page: that makes every change anywhere restyle the whole app.
    document.documentElement.classList.toggle("dialog-open", ++dialogs > 0);
    return () => {
      document.removeEventListener("keydown", key);
      document.body.style.overflow = overflow;
      document.documentElement.classList.toggle("dialog-open", --dialogs > 0);
      if (opener?.isConnected) opener.focus({ preventScroll: true }); // hand focus back to whatever opened the dialog
    };
  }, []);
  return (
    <div class={cx("backdrop", closing && "closing")} onClick={(e) => e.target === e.currentTarget && close()}>
      <div class={cx("sheet", (large || big) && "sheet-lg", big && "sheet-big", scrollable && "sheet-scrollable", full && "sheet-full", className)} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={box}>
        <div class="sheet-head"><span>{title}</span><IconButton icon="x" label="Close" onClick={close} /></div>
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

const SELECT_LIMIT = 300; // rendered rows; past this, typing narrows the list (hundreds of branches stay instant)
export type SelectOption = { value: string; label: string; hint?: string; disabled?: boolean };

function Marked({ text, q }: { text: string; q: string }) {
  const ranges = q ? matchRanges(text, q) : [];
  if (!ranges.length) return <>{text}</>;
  const out: ComponentChildren[] = [];
  let at = 0;
  ranges.forEach(([a, b], i) => { if (a > at) out.push(text.slice(at, a)); out.push(<mark key={i}>{text.slice(a, b)}</mark>); at = b; });
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

/**
 * The app's one dropdown, used instead of native <select> everywhere so it looks and behaves the same on every OS and can be searched.
 * Long lists (more than 8 options, or `search`) get a filter box: every typed word must match label, value or hint, best matches first.
 * Keyboard: arrows / Page / Home / End move, Enter picks, Escape closes, typing on the closed button starts a search (or jumps, for
 * short lists). The menu is position: fixed, so a scrolling sheet or card never clips it, and it opens upward when there is no room.
 * Pure UI: options and value come from the caller. `empty` is the text shown while there is nothing to choose (loading, none found).
 */
export function Select({ id, value, options, onChange, disabled, placeholder = "Choose…", empty, label, search, searchPlaceholder, sm, inline, class: cls }: {
  id?: string; value: string; options: SelectOption[]; onChange: (value: string) => void; disabled?: boolean; placeholder?: string; empty?: string;
  label?: string; search?: boolean; searchPlaceholder?: string; sm?: boolean; inline?: boolean; class?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const [pos, setPos] = useState<Record<string, string> | null>(null);
  const root = useRef<HTMLDivElement>(null), btn = useRef<HTMLButtonElement>(null), pop = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLUListElement>(null);
  const uid = useId();
  const base = (id ?? "sel") + "-" + uid.replace(/[^A-Za-z0-9_-]/g, "");
  const searchable = search ?? options.length > 8;
  const shown = useMemo(() => matchOptions(options, q), [options, q]);
  const rows = shown.length > SELECT_LIMIT ? shown.slice(0, SELECT_LIMIT) : shown;
  const current = options.find((o) => o.value === value);
  const none = !options.length;

  const place = () => {
    const b = btn.current;
    if (!b) return;
    const r = b.getBoundingClientRect();
    const vv = window.visualViewport;
    const top0 = vv?.offsetTop ?? 0, bottom0 = vv ? vv.offsetTop + vv.height : innerHeight; // the visible area, minus an on-screen keyboard
    if (r.bottom < top0 || r.top > bottom0) { setOpen(false); setQ(""); return; }      // the button scrolled away
    const below = bottom0 - r.bottom - 8, above = r.top - top0 - 8;
    const up = below < 240 && above > below;
    const width = Math.min(Math.max(r.width, 220), innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, innerWidth - width - 8));
    const maxHeight = Math.max(140, Math.min(420, up ? above : below));
    const px = (n: number) => `${Math.round(n)}px`; // Preact 11 does not add "px" to numbers
    setPos({ left: px(left), width: px(width), maxHeight: px(maxHeight), ...(up ? { bottom: px(innerHeight - r.top + 4) } : { top: px(r.bottom + 4) }) });
  };
  const firstEnabled = (from: number, step: 1 | -1, items: SelectOption[] = rows) => {
    for (let i = from; i >= 0 && i < items.length; i += step) if (!items[i]!.disabled) return i;
    return -1;
  };
  const openMenu = (typed = "") => {
    if (disabled || none) return;
    setQ(typed);
    const items = typed ? matchOptions(options, typed) : options;
    const sel = typed ? -1 : items.findIndex((o) => o.value === value);
    setAt(sel >= 0 ? sel : Math.max(0, firstEnabled(0, 1, items)));
    place();
    setOpen(true);
  };
  const close = (refocus = true) => { setOpen(false); setQ(""); if (refocus) btn.current?.focus({ preventScroll: true }); };
  const choose = (o: SelectOption | undefined) => {
    if (!o || o.disabled) return;
    if (o.value !== value) onChange(o.value);
    close();
  };

  useEffect(() => {
    if (!open) return;
    const wide = matchMedia("(pointer: fine)").matches;
    // Phones: only raise the keyboard for long lists, where typing is the point; short ones are quicker to tap.
    if (searchable && (wide || options.length > 20 || q)) input.current?.focus({ preventScroll: true }); else list.current?.focus({ preventScroll: true });
    const away = (e: Event) => { if (!root.current?.contains(e.target as Node)) close(false); };
    const moved = (e: Event) => { if (!pop.current?.contains(e.target as Node)) place(); };
    document.addEventListener("pointerdown", away);
    addEventListener("scroll", moved, true);
    addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    return () => {
      document.removeEventListener("pointerdown", away);
      removeEventListener("scroll", moved, true);
      removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
    };
  }, [open]);
  useEffect(() => { if (open && q) setAt(Math.max(0, firstEnabled(0, 1))); }, [q]);
  useEffect(() => { if (open) list.current?.children[at]?.scrollIntoView({ block: "nearest" }); }, [at, open]);

  const move = (step: number) => {
    if (!rows.length) return;
    const target = Math.max(0, Math.min(rows.length - 1, at + step));
    const next = firstEnabled(target, step > 0 ? 1 : -1);
    setAt(next >= 0 ? next : at);
  };
  const jump = (ch: string, from: number) => { // type-ahead without a search box: the next option starting with that letter
    const c = ch.toLowerCase();
    for (let k = 1; k <= rows.length; k++) { const i = (from + k) % rows.length; if (!rows[i]!.disabled && rows[i]!.label.toLowerCase().startsWith(c)) return setAt(i); }
  };
  const menuKey = (e: KeyboardEvent) => {
    const inList = e.target === list.current;
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "PageDown") { e.preventDefault(); move(8); }
    else if (e.key === "PageUp") { e.preventDefault(); move(-8); }
    else if (e.key === "Home" && inList) { e.preventDefault(); setAt(Math.max(0, firstEnabled(0, 1))); }
    else if (e.key === "End" && inList) { e.preventDefault(); setAt(Math.max(0, firstEnabled(rows.length - 1, -1))); }
    else if (e.key === "Enter") { e.preventDefault(); choose(rows[at]); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }  // stop here: an enclosing Sheet must stay open
    else if (e.key === "Tab") { e.preventDefault(); e.stopPropagation(); close(); }
    else if (inList && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (searchable) { setQ(q + e.key); input.current?.focus(); } else jump(e.key, at);
    }
  };
  const buttonKey = (e: KeyboardEvent) => {
    if (open) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); openMenu(); }
    else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey && !disabled && !none) {
      e.preventDefault();
      if (searchable) openMenu(e.key);
      else { openMenu(); const sel = options.findIndex((o) => o.value === value); setTimeout(() => jump(e.key, sel)); }
    }
  };

  useBackCloses(() => close(), open);
  const optId = (i: number) => `${base}-o${i}`;
  return (
    <div class={cx("sel", sm && "sel-sm", inline && "sel-inline", open && "sel-open", cls)} ref={root}>
      <button type="button" id={id} ref={btn} class="sel-btn" disabled={disabled || none} aria-haspopup="listbox" aria-expanded={open}
        aria-controls={open ? `${base}-list` : undefined} aria-label={label} onClick={() => (open ? close() : openMenu())} onKeyDown={buttonKey}>
        <span class={cx("sel-value truncate", !current && "sel-placeholder")}>{current?.label ?? (none ? empty ?? placeholder : placeholder)}</span>
        {current?.hint && <span class="sel-hint truncate">{current.hint}</span>}
        <Icon name="chevron-down" size={16} class="sel-chev" />
      </button>
      {open && pos && (
        <div class="sel-pop" ref={pop} style={pos} onKeyDown={menuKey}>
          {searchable && <div class="sel-search">
            <Icon name="search" size={15} />
            <input ref={input} type="text" role="combobox" aria-expanded="true" aria-controls={`${base}-list`} aria-autocomplete="list"
              aria-activedescendant={rows[at] ? optId(at) : undefined} aria-label={`Search ${label ?? "options"}`} placeholder={searchPlaceholder ?? "Search…"}
              value={q} autocapitalize="none" autocorrect="off" spellcheck={false} onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)} />
          </div>}
          <ul class="sel-list" id={`${base}-list`} ref={list} role="listbox" tabIndex={-1} aria-label={label}
            aria-activedescendant={!searchable && rows[at] ? optId(at) : undefined}>
            {rows.map((o, i) => (
              <li key={o.value} id={optId(i)} role="option" aria-selected={o.value === value} aria-disabled={o.disabled || undefined}
                class={cx("sel-opt", i === at && "active", o.disabled && "disabled")} onPointerMove={() => i !== at && !o.disabled && setAt(i)} onClick={() => choose(o)}>
                <span class="sel-opt-label"><Marked text={o.label} q={q} /></span>
                {o.hint && <span class="sel-opt-hint">{o.hint}</span>}
                <Icon name="check" size={14} class="sel-check" />
              </li>
            ))}
            {!shown.length && <li class="sel-note" role="presentation">No match for “{q.trim()}”.</li>}
            {shown.length > rows.length && <li class="sel-note" role="presentation">{shown.length - rows.length} more. Keep typing to narrow the list.</li>}
          </ul>
          {searchable && options.length > 12 && <div class="sel-foot" aria-live="polite">{q.trim() ? `${shown.length} of ${options.length}` : `${options.length} options`}</div>}
        </div>
      )}
    </div>
  );
}
