import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ago, api, toast, useLoad } from "./api.ts";
import { type LogRow, clock, dayLabel, mergeRows, nearBottom, sameDay, splitMatch, stamp, toText } from "./logfmt.ts";
import { useFlag } from "./prefs.ts";
import { href } from "./router.ts";
import { Badge, Button, ErrorBox, Header, IconButton, LinkButton, Segmented, Spinner } from "./ui.tsx";

type Counts = { info: number; warn: number; error: number };
type Page = { rows: LogRow[]; hasMore: boolean; counts: Counts; newest: number };
const PAGE = 200, KEEP = 3000;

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

/**
 * The full log viewer: level filters with counts, search with highlighting, live tail (pins to the bottom, pauses when you scroll
 * up and offers a "new entries" jump), older entries on demand, day separators, wrap, copy and download.
 * Everything is read from the server's synced copy of the device log, so it works while the device is offline too.
 */
export function LogViewer({ id, name, initialLevel = "" }: { id: string; name: string; initialLevel?: string }) {
  const [level, setLevel] = useState(["info", "warn", "error"].includes(initialLevel) ? initialLevel : "");
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");                 // the search actually applied (debounced)
  const [rows, setRows] = useState<LogRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [counts, setCounts] = useState<Counts>({ info: 0, warn: 0, error: 0 });
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState("");
  const [unseen, setUnseen] = useState(0);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [reloadN, setReloadN] = useState(0);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [live, setLive] = useFlag("logs-live", true);
  const [wrap, setWrap] = useFlag("logs-wrap", true);

  const scroller = useRef<HTMLDivElement>(null);
  const cursor = useRef(0);                       // highest seq seen: the live tail asks for everything after it
  const stick = useRef(true);                     // keep pinned to the newest entry
  const restore = useRef<number | null>(null);    // scrollHeight before prepending older entries

  useEffect(() => { const t = setTimeout(() => setQ(qInput.trim()), 250); return () => clearTimeout(t); }, [qInput]);

  // (re)load the newest page whenever the filters change
  useEffect(() => {
    let dead = false;
    setLoading(true);
    fetchLogs(id, { level, q }).then((p) => {
      if (dead) return;
      setRows(p.rows); setHasMore(p.hasMore); setCounts(p.counts); cursor.current = p.newest;
      setError(""); setUnseen(0); stick.current = true; setLoading(false); setUpdatedAt(Date.now()); setOpen(new Set());
    }).catch((e) => { if (!dead) { setError((e as Error).message); setLoading(false); } });
    return () => { dead = true; };
  }, [id, level, q, reloadN]);

  // live tail: only what is newer than the cursor, and only while the tab is visible
  useEffect(() => {
    if (!live) return;
    let dead = false, busy = false;
    const tick = async () => {
      if (dead || busy || document.hidden) return;
      busy = true;
      try {
        const p = await fetchLogs(id, { level, q, after: cursor.current, limit: 500 });
        if (dead) return;
        cursor.current = Math.max(cursor.current, p.newest); setCounts(p.counts); setUpdatedAt(Date.now());
        if (p.rows.length) {
          const el = scroller.current;
          const pinned = !el || nearBottom(el.scrollTop, el.clientHeight, el.scrollHeight);
          stick.current = pinned;
          setRows((r) => { const m = mergeRows(r, p.rows); return pinned ? m.slice(-KEEP) : m; });
          if (!pinned) setUnseen((u) => u + p.rows.length);
        }
      } catch {} finally { busy = false; }
    };
    const t = setInterval(tick, 3000);
    const vis = () => { if (!document.hidden) void tick(); };
    document.addEventListener("visibilitychange", vis);
    return () => { dead = true; clearInterval(t); document.removeEventListener("visibilitychange", vis); };
  }, [id, level, q, live]);

  // after every change of rows: keep the scroll position stable (older entries) or pinned (new entries)
  useEffect(() => {
    const el = scroller.current; if (!el) return;
    if (restore.current !== null) { el.scrollTop += el.scrollHeight - restore.current; restore.current = null; }
    else if (stick.current) el.scrollTop = el.scrollHeight;
  }, [rows]);

  const onScroll = () => {
    const el = scroller.current; if (!el) return;
    stick.current = nearBottom(el.scrollTop, el.clientHeight, el.scrollHeight);
    if (stick.current && unseen) setUnseen(0);
  };
  const jump = () => { stick.current = true; setUnseen(0); const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; };

  const loadOlder = async () => {
    if (!rows.length || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const p = await fetchLogs(id, { level, q, before: rows[0]!.seq });
      stick.current = false; restore.current = scroller.current?.scrollHeight ?? 0;
      setRows((r) => mergeRows(p.rows, r)); setHasMore(p.hasMore);
    } catch (e) { toast((e as Error).message, true); }
    setLoadingOlder(false);
  };

  const copy = async () => { try { await navigator.clipboard.writeText(toText(rows)); toast(`Copied ${rows.length} entries`); } catch { toast("Could not copy; use Download instead", true); } };
  const download = () => {
    const url = URL.createObjectURL(new Blob([toText(rows)], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url; a.download = `doroko-${name.replace(/[^A-Za-z0-9._-]+/g, "_")}-${stamp(Date.now()).slice(0, 10)}.log`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const toggle = (seq: number) => setOpen((s) => { const n = new Set(s); if (n.has(seq)) n.delete(seq); else n.add(seq); return n; });

  const total = counts.info + counts.warn + counts.error;
  return (
    <div class={"logview" + (wrap ? " wrapped" : "")}>
      <div class="logbar">
        <div class="logbar-row">
          <Segmented label="Level" value={level} onChange={setLevel}
            options={[["", `All ${total}`], ["info", `Info ${counts.info}`], ["warn", `Warn ${counts.warn}`], ["error", `Error ${counts.error}`]]} />
          <div class="cluster logtools">
            <Button sm ghost class={live ? "btn-on" : ""} aria-pressed={live} onClick={() => setLive(!live)}><span class={"dot" + (live ? " dot-on" : "")} />Live</Button>
            <Button sm ghost class={wrap ? "btn-on" : ""} aria-pressed={wrap} onClick={() => setWrap(!wrap)}>Wrap</Button>
            <IconButton icon="copy" label="Copy the shown entries" disabled={!rows.length} onClick={copy} />
            <IconButton icon="download" label="Download the shown entries" disabled={!rows.length} onClick={download} />
            <IconButton icon="refresh" label="Reload" onClick={() => setReloadN((n) => n + 1)} />
          </div>
        </div>
        <input type="search" aria-label="Search log messages" placeholder="Search messages" value={qInput} autocapitalize="none" autocorrect="off"
          onInput={(e) => setQInput((e.target as HTMLInputElement).value)} />
      </div>

      <div class="logrows" ref={scroller} onScroll={onScroll}>
        {error && <div class="pad"><ErrorBox msg={error} retry={() => setReloadN((n) => n + 1)} /></div>}
        {loading && !rows.length && <Spinner />}
        {hasMore && <div class="logmore"><Button sm disabled={loadingOlder} onClick={loadOlder}>{loadingOlder ? "Loading…" : "Load older entries"}</Button></div>}
        {!loading && !rows.length && !error && (
          <div class="logempty">{q || level ? "No entries match these filters." : "No log entries yet. They appear here as soon as the daemon connects."}</div>
        )}
        {rows.map((r, i) => (
          <Fragment key={r.seq}>
            {(i === 0 || !sameDay(rows[i - 1]!.ts, r.ts)) && <div class="logday">{dayLabel(r.ts)}</div>}
            <Row r={r} q={q} open={open.has(r.seq)} onToggle={() => toggle(r.seq)} />
          </Fragment>
        ))}
        {unseen > 0 && <Button primary sm icon="arrow-down" class="logjump" onClick={jump}>{unseen} new</Button>}
      </div>

      <div class="logfoot faint xs">
        <span>{rows.length} shown{hasMore ? " · older entries available" : ""}{q || level ? " · filtered" : ""}</span>
        <span>{live ? (updatedAt ? `Live · updated ${ago(updatedAt)}` : "Live") : "Paused"}</span>
      </div>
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
        <Badge>{data.counts.info + data.counts.warn + data.counts.error} entries</Badge>
        {data.counts.warn > 0 && <Badge tone="warn">{data.counts.warn} warnings</Badge>}
        {data.counts.error > 0 && <Badge tone="danger">{data.counts.error} errors</Badge>}
      </div>
      {data.rows.length ? <div class="logrows compact">{data.rows.map((r) => <Row key={r.seq} r={r} q="" />)}</div> : <p class="faint small">No log entries yet.</p>}
      <LinkButton block href={href(["d", id, "logs"])}>Open full log</LinkButton>
    </div>
  );
}

export function LogsPage({ id, level }: { id: string; level?: string }) {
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
