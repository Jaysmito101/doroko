import { usePageTitle } from "./prefs.ts";
import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ago, api, toast, useLoad } from "./api.ts";
import { type LogRow, clock, dayLabel, mergeRows, nearBottom, sameDay, splitMatch, stamp, toText } from "./logfmt.ts";
import { useFlag } from "./prefs.ts";
import { href } from "./router.ts";
import { Badge, Button, ErrorBox, Header, IconButton, LinkButton, Segmented, Sheet, Spinner } from "./ui.tsx";

type Counts = { info: number; warn: number; error: number };
type Page = { rows: LogRow[]; hasMore: boolean; counts: Counts; newest: number; total: number; pos: number };
// A page is a bounded window of the log, so the screen stays light however large the log grows. Smaller on phones.
const PAGE = typeof matchMedia === "function" && matchMedia("(max-width: 700px)").matches ? 100 : 200;
const KEEP = PAGE * 3; // while tailing live, the oldest rows scroll out of memory beyond this

async function fetchLogs(id: string, p: { level?: string; q?: string; before?: number; after?: number; limit?: number }): Promise<Page> {
  const sp = new URLSearchParams();
  if (p.level) sp.set("level", p.level);
  if (p.q) sp.set("q", p.q);
  if (p.before) sp.set("before", String(p.before));
  if (p.after !== undefined) sp.set("after", String(p.after));
  sp.set("limit", String(p.limit ?? PAGE));
  const r = await api<Page>(`/api/devices/${id}/logs?${sp}`);
  if (!r.ok) throw new Error(r.status === 404 ? "Device not found" : "Could not load the log");
  return r.data;
}

/** A message with the search term highlighted. */
const Msg = ({ text, q }: { text: string; q: string }) => <>{splitMatch(text, q).map((s, i) => (s.hit ? <mark class="logmark" key={i}>{s.text}</mark> : s.text))}</>;

function Row({ r, q, open, onToggle }: { r: LogRow; q: string; open?: boolean; onToggle?: () => void }) {
  return (
    <div class={`logrow lv-${r.level}${open ? " open" : ""}`} onClick={onToggle}>
      <time class="logtime" title={stamp(r.ts)}>{clock(r.ts)}</time>
      <span class="loglvl">{r.level}</span>
      <span class="logmsg"><Msg text={r.msg} q={q} /></span>
    </div>
  );
}

function ClearSheet({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const clear = async (olderThanDays?: number) => {
    const what = olderThanDays ? `all entries older than ${olderThanDays} day${olderThanDays === 1 ? "" : "s"}` : "the whole log";
    if (!confirm(`Delete ${what} from the server's copy? This cannot be undone.`)) return;
    setBusy(true);
    const r = await api<{ removed: number }>(`/api/devices/${id}/logs`, "DELETE", olderThanDays ? { olderThanDays } : {});
    setBusy(false);
    if (r.ok) { toast(`Cleared ${r.data.removed} entr${r.data.removed === 1 ? "y" : "ies"}`); onDone(); onClose(); } else toast("Could not clear the log", true);
  };
  return (
    <Sheet title="Clear log" onClose={onClose}>
      <p class="muted small">
        This deletes the copy of the log stored on the server (what you see here). Cleared entries are <b>not</b> sent again when the device reconnects.
        The device keeps its own log file; clear that on the device with <code>doroko logs --clear</code>.
      </p>
      <div class="stack tight">
        <Button block disabled={busy} onClick={() => clear(7)}>Clear entries older than 7 days</Button>
        <Button block disabled={busy} onClick={() => clear(1)}>Clear entries older than 1 day</Button>
        <Button block danger icon="trash" disabled={busy} onClick={() => clear()}>Clear everything</Button>
      </div>
    </Sheet>
  );
}

/**
 * The full log viewer. The log is shown one bounded page at a time (Older / Newer / Back to live), with level filters and counts,
 * search with highlighting, a live tail on the newest page (pins to the bottom, pauses when you scroll up), day separators, wrap,
 * copy, download and clear. It reads the server's synced copy, so it works while the device is offline too.
 */
export function LogViewer({ id, name, initialLevel = "" }: { id: string; name: string; initialLevel?: string }) {
  const [level, setLevel] = useState(["info", "warn", "error"].includes(initialLevel) ? initialLevel : "");
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");                 // the search actually applied (debounced)
  const [rows, setRows] = useState<LogRow[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [hasNewer, setHasNewer] = useState(false); // true while viewing an older page (live is paused)
  const [counts, setCounts] = useState<Counts>({ info: 0, warn: 0, error: 0 });
  const [total, setTotal] = useState(0);
  const [pos, setPos] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busyNav, setBusyNav] = useState(false);
  const [error, setError] = useState("");
  const [unseen, setUnseen] = useState(0);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [reloadN, setReloadN] = useState(0);
  const [clearing, setClearing] = useState(false);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [live, setLive] = useFlag("logs-live", true);
  const [wrap, setWrap] = useFlag("logs-wrap", true);

  const scroller = useRef<HTMLDivElement>(null);
  const cursor = useRef(0);                       // highest seq seen: the live tail asks for everything after it
  const stick = useRef(true);                     // keep pinned to the newest entry
  const toTop = useRef(false);                    // after paging forward, start reading at the top of the page

  useEffect(() => { const t = setTimeout(() => setQ(qInput.trim()), 250); return () => clearTimeout(t); }, [qInput]);

  const apply = (p: Page, mode: { newer: boolean; top?: boolean }) => {
    setRows(p.rows); setHasOlder(p.hasMore); setHasNewer(mode.newer); setCounts(p.counts); setTotal(p.total); setPos(p.pos);
    setError(""); setUnseen(0); setOpen(new Set()); setUpdatedAt(Date.now());
    stick.current = !mode.top; toTop.current = !!mode.top;
    if (!mode.newer) cursor.current = p.newest;
  };

  // (re)load the newest page whenever the filters change
  useEffect(() => {
    let dead = false;
    setLoading(true);
    fetchLogs(id, { level, q }).then((p) => { if (!dead) { apply(p, { newer: false }); setLoading(false); } })
      .catch((e) => { if (!dead) { setError((e as Error).message); setLoading(false); } });
    return () => { dead = true; };
  }, [id, level, q, reloadN]);

  // live tail: only on the newest page, only what is newer than the cursor, only while the tab is visible
  useEffect(() => {
    if (!live || hasNewer) return;
    let dead = false, busy = false;
    const tick = async () => {
      if (dead || busy || document.hidden) return;
      busy = true;
      try {
        const p = await fetchLogs(id, { level, q, after: cursor.current, limit: 500 });
        if (dead) return;
        cursor.current = Math.max(cursor.current, p.newest); setCounts(p.counts); setTotal(p.total); setUpdatedAt(Date.now());
        if (p.rows.length) {
          const el = scroller.current;
          const pinned = !el || nearBottom(el.scrollTop, el.clientHeight, el.scrollHeight);
          stick.current = pinned;
          setPos(p.pos);
          setRows((r) => {
            const m = mergeRows(r, p.rows);
            if (!pinned || m.length <= KEEP) return m;
            setHasOlder(true); return m.slice(-KEEP); // trimmed the oldest: they are one "Older" away
          });
          if (!pinned) setUnseen((u) => u + p.rows.length);
        }
      } catch {} finally { busy = false; }
    };
    const t = setInterval(tick, 3000);
    const vis = () => { if (!document.hidden) void tick(); };
    document.addEventListener("visibilitychange", vis);
    return () => { dead = true; clearInterval(t); document.removeEventListener("visibilitychange", vis); };
  }, [id, level, q, live, hasNewer]);

  // after rows change: pinned to the newest entry, or at the top of a page we just paged forward to
  useEffect(() => {
    const el = scroller.current; if (!el) return;
    if (toTop.current) { el.scrollTop = 0; toTop.current = false; }
    else if (stick.current) el.scrollTop = el.scrollHeight;
  }, [rows]);

  const onScroll = () => {
    const el = scroller.current; if (!el) return;
    stick.current = nearBottom(el.scrollTop, el.clientHeight, el.scrollHeight);
    if (stick.current && unseen) setUnseen(0);
  };
  const jump = () => { stick.current = true; setUnseen(0); const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; };

  const nav = async (fn: () => Promise<void>) => { if (busyNav) return; setBusyNav(true); try { await fn(); } catch (e) { toast((e as Error).message, true); } setBusyNav(false); };
  const goOlder = () => nav(async () => { apply(await fetchLogs(id, { level, q, before: rows[0]!.seq }), { newer: true }); });
  const goNewer = () => nav(async () => {
    const p = await fetchLogs(id, { level, q, after: rows.at(-1)!.seq, limit: PAGE });
    if (p.rows.length < PAGE) setReloadN((n) => n + 1);       // reached the end: back to the live page
    else { p.hasMore = true; apply(p, { newer: true, top: true }); }
  });
  const goLatest = () => setReloadN((n) => n + 1);

  const copy = async () => { try { await navigator.clipboard.writeText(toText(rows)); toast(`Copied ${rows.length} entries`); } catch { toast("Could not copy; use Download instead", true); } };
  const download = () => {
    const url = URL.createObjectURL(new Blob([toText(rows)], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url; a.download = `doroko-${name.replace(/[^A-Za-z0-9._-]+/g, "_")}-${stamp(Date.now()).slice(0, 10)}.log`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const toggle = (seq: number) => setOpen((s) => { const n = new Set(s); if (n.has(seq)) n.delete(seq); else n.add(seq); return n; });

  const all = counts.info + counts.warn + counts.error;
  const first = rows.length ? Math.max(1, pos - rows.length + 1) : 0;
  const fmt = (n: number) => n.toLocaleString();
  return (
    <div class={"logview" + (wrap ? " wrapped" : "")}>
      <div class="logbar">
        <div class="logbar-row">
          <Segmented label="Level" value={level} onChange={setLevel}
            options={[["", `All ${fmt(all)}`], ["info", `Info ${fmt(counts.info)}`], ["warn", `Warn ${fmt(counts.warn)}`], ["error", `Error ${fmt(counts.error)}`]]} />
          <div class="cluster logtools">
            <Button sm ghost class={live && !hasNewer ? "btn-on" : ""} aria-pressed={live} disabled={hasNewer} onClick={() => setLive(!live)}><span class={"dot" + (live && !hasNewer ? " dot-on" : "")} />Live</Button>
            <Button sm ghost class={wrap ? "btn-on" : ""} aria-pressed={wrap} onClick={() => setWrap(!wrap)}>Wrap</Button>
            <IconButton icon="copy" label="Copy the shown entries" disabled={!rows.length} onClick={copy} />
            <IconButton icon="download" label="Download the shown entries" disabled={!rows.length} onClick={download} />
            <IconButton icon="refresh" label="Reload" onClick={() => setReloadN((n) => n + 1)} />
            <IconButton icon="trash" label="Clear the log…" disabled={!all} onClick={() => setClearing(true)} />
          </div>
        </div>
        <input type="search" aria-label="Search log messages" placeholder="Search messages" value={qInput} autocapitalize="none" autocorrect="off"
          onInput={(e) => setQInput((e.target as HTMLInputElement).value)} />
      </div>

      <div class="logrows" ref={scroller} onScroll={onScroll}>
        {error && <div class="pad"><ErrorBox msg={error} retry={() => setReloadN((n) => n + 1)} /></div>}
        {loading && !rows.length && <Spinner />}
        {hasOlder && rows.length > 0 && <div class="logmore"><Button sm icon="chevron-left" disabled={busyNav} onClick={goOlder}>{busyNav ? "Loading…" : "Older entries"}</Button></div>}
        {!loading && !rows.length && !error && (
          <div class="logempty">{q || level ? "No entries match these filters." : "No log entries yet. They appear here as soon as the daemon connects."}</div>
        )}
        {rows.map((r, i) => (
          <Fragment key={r.seq}>
            {(i === 0 || !sameDay(rows[i - 1]!.ts, r.ts)) && <div class="logday">{dayLabel(r.ts)}</div>}
            <Row r={r} q={q} open={open.has(r.seq)} onToggle={() => toggle(r.seq)} />
          </Fragment>
        ))}
        {hasNewer && rows.length > 0 && (
          <div class="logmore logmore-end">
            <Button sm disabled={busyNav} onClick={goNewer}>Newer entries</Button>
            <Button sm primary disabled={busyNav} onClick={goLatest}>Back to live</Button>
          </div>
        )}
        {unseen > 0 && <Button primary sm icon="arrow-down" class="logjump" onClick={jump}>{unseen} new</Button>}
      </div>

      <div class="logfoot faint xs">
        <span>{rows.length ? `${fmt(first)}–${fmt(pos)} of ${fmt(total)}` : "0 entries"}{q || level ? " · filtered" : ""}</span>
        <span>{hasNewer ? "Viewing older entries · live paused" : live ? (updatedAt ? `Live · updated ${ago(updatedAt)}` : "Live") : "Paused"}</span>
      </div>
      {clearing && <ClearSheet id={id} onClose={() => setClearing(false)} onDone={() => setReloadN((n) => n + 1)} />}
    </div>
  );
}

/** Compact peek for the device page: the latest few entries, plus a link to the full viewer. */
export function LogPreview({ id }: { id: string }) {
  const { data, error } = useLoad(() => fetchLogs(id, { limit: 8 }), [id], 5000);
  if (error) return <ErrorBox msg={error} />;
  if (!data) return <Spinner />;
  return (
    <div class="stack tight">
      <div class="cluster">
        <Badge>{(data.counts.info + data.counts.warn + data.counts.error).toLocaleString()} entries</Badge>
        {data.counts.warn > 0 && <Badge tone="warn">{data.counts.warn.toLocaleString()} warnings</Badge>}
        {data.counts.error > 0 && <Badge tone="danger">{data.counts.error.toLocaleString()} errors</Badge>}
      </div>
      {data.rows.length ? <div class="logrows compact">{data.rows.map((r) => <Row key={r.seq} r={r} q="" />)}</div> : <p class="faint small">No log entries yet.</p>}
      <LinkButton block href={href(["d", id, "logs"])}>Open full log</LinkButton>
    </div>
  );
}

export function LogsPage({ id, level }: { id: string; level?: string }) {
  usePageTitle("Logs");
  const dev = useLoad(async () => {
    const r = await api<{ id: string; name: string }[]>("/api/devices");
    return r.ok ? r.data.find((d) => d.id === id) ?? null : null;
  }, [id]);
  return (
    <>
      <Header title="Daemon log" sub={dev.data?.name} showBack />
      <div class="logpage"><LogViewer id={id} name={dev.data?.name ?? "device"} initialLevel={level} /></div>
    </>
  );
}
