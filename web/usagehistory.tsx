import { useEffect, useMemo, useState } from "preact/hooks";
import { addUsed, dayOf, DAY, none, RANGES, type Range, type UsageHistory, type Used, type UsedChat } from "../shared/usagelog.ts";
import { rpc } from "./api.ts";
import { readCachedSchedule, writeCachedSchedule } from "./chats-cache.ts";
import { Plot, Table } from "./learn-charts.tsx";
import { href } from "./router.ts";
import { Segmented } from "./ui.tsx";

/** The first protocol whose devices keep this. */
export const HISTORY_FROM = 73;
type Dev = { id: string; name: string; online: boolean; protocol?: number };
const short = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const money = (n: number) => n > 0 && n < 0.01 ? "< $0.01" : n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: n >= 1000 ? 0 : 2, minimumFractionDigits: n >= 1000 ? 0 : 2 });
const tokens = (u: Used) => u.input + u.output;
const date = (day: number) => new Date(day * DAY).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const AGENTS: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity" };
export type By = "who" | "model";
export type Series = { id: string; name: string; /** 1 to 7, or 0 for what is summed up as Other. */ color: number; days: Map<number, Used> };
export const COLORS = 7;

/** One series per agent or model, over all devices. A series keeps its colour whatever range is shown: it goes by the whole time. */
export function seriesOf(all: UsageHistory[], by: By): Series[] {
  const m = new Map<string, { name: string; total: Used; days: Map<number, Used> }>();
  for (const h of all) for (const d of h.days) {
    const id = by === "who" ? d.who : `${d.agent}/${d.model}`;
    const name = by === "model" ? d.model.replace(/^.*\//, "") || `${AGENTS[d.agent] ?? d.agent}, default model` : d.who === "chats" ? "Your chats" : d.who === "background" ? "Behind the scenes" : d.who === "editor" ? "Code editor" : h.names[d.who] ?? "Deleted agent";
    const s = m.get(id) ?? { name, total: none(), days: new Map<number, Used>() }; m.set(id, s);
    if (s.name === "Deleted agent") s.name = name;
    addUsed(s.total, d); s.days.set(d.day, addUsed(s.days.get(d.day) ?? none(), d));
  }
  return [...m].sort((a, b) => tokens(b[1].total) - tokens(a[1].total) || a[0].localeCompare(b[0])).map(([id, s], i) => ({ id, name: s.name, color: i < COLORS ? i + 1 : 0, days: s.days }));
}
/** A round number at or above the highest column, with the steps below it. */
export function ticks(max: number): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / 3, p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].find((x) => x * p >= raw)! * p;
  return Array.from({ length: Math.ceil(max / step - 1e-9) + 1 }, (_, i) => i * step);
}

function useHistory(devs: Dev[]) {
  const [got, set] = useState<Record<string, UsageHistory>>({}), able = devs.filter((d) => (d.protocol ?? 1) >= HISTORY_FROM), key = able.map((d) => d.id + d.online).join();
  useEffect(() => {
    let on = true;
    const put = (id: string, h: UsageHistory) => { if (on) set((x) => ({ ...x, [id]: h })); };
    const look = () => { if (!document.hidden) for (const d of able) if (d.online) void rpc<UsageHistory>(d.id, "usage.history", { tz: new Date().getTimezoneOffset() }).then((h) => { put(d.id, h); void writeCachedSchedule("@used:" + d.id, h); }, () => { /* what was known stays */ }); };
    for (const d of able) void readCachedSchedule<UsageHistory>("@used:" + d.id).then((c) => { if (on && Array.isArray(c?.value?.days)) set((x) => x[d.id] ? x : { ...x, [d.id]: c.value }); });
    look();
    const timer = setInterval(look, 60_000);
    return () => { on = false; clearInterval(timer); };
  }, [key]);
  return able.flatMap((d) => got[d.id] ? [{ dev: d, h: got[d.id]! }] : []);
}

/** What was used over time: by whom, on which model, and what it would cost. */
export function UsageOverTime({ devs }: { devs: Dev[] }) {
  const all = useHistory(devs);
  return all.some((x) => x.h.days.length) ? <History all={all} old={devs.filter((d) => (d.protocol ?? 1) < HISTORY_FROM)} /> : null;
}
export function History({ all, old = [] }: { all: { dev: Dev; h: UsageHistory }[]; old?: Dev[] }) {
  const [range, setRange] = useState<Range>(30), [what, setWhat] = useState<"tokens" | "cost">("tokens"), [by, setBy] = useState<By>("who");
  const series = useMemo(() => seriesOf(all.map((x) => x.h), by), [all.map((x) => x.h), by]);
  const today = dayOf(Date.now(), new Date().getTimezoneOffset()), first = today - range + 1, days = Array.from({ length: range }, (_, i) => first + i);
  const value = (u?: Used) => !u ? 0 : what === "cost" ? u.cost : tokens(u), say = (u: Used) => what === "cost" ? money(u.cost) : short.format(tokens(u));
  const inRange = (s: Series) => days.reduce((n, d) => { const u = s.days.get(d); return u ? addUsed(n, u) : n; }, none());
  const rows = series.map((s) => ({ s, u: inRange(s) })).filter((r) => r.u.replies).sort((a, b) => value(b.u) - value(a.u)), total = rows.reduce((n, r) => addUsed(n, r.u), none());
  // the columns: those with a colour of their own, and the rest as one
  const own = series.filter((s) => s.color), rest = series.filter((s) => !s.color);
  const columns = days.map((day) => {
    const other = rest.reduce((n, s) => { const u = s.days.get(day); return u ? addUsed(n, u) : n; }, none());
    const parts = [...own.map((s) => ({ name: s.name, color: s.color, u: s.days.get(day) ?? none() })), { name: "Other", color: 0, u: other }].filter((p) => value(p.u) > 0);
    return { day, parts, sum: parts.reduce((n, p) => addUsed(n, p.u), none()) };
  });
  const scale = ticks(Math.max(...columns.map((c) => value(c.sum)))), top = scale.at(-1)!, max = Math.max(1e-9, ...rows.map((r) => value(r.u)));
  const H = 200, up = 10, down = H - 24, left = 46, right = 4, slot = (w: number) => (w - left - right) / range, x = (i: number, w: number) => left + slot(w) * (i + .5), y = (v: number) => down - v / top * (down - up);
  const axis = (v: number) => what === "cost" ? "$" + (top < 10 ? v.toFixed(top < 1 ? 2 : 1) : short.format(v)) : short.format(v);
  const chats = all.flatMap(({ dev, h }) => h.chats[range].map((c) => ({ ...c, dev }))).sort((a, b) => value(b) - value(a)).slice(0, 8), since = Math.min(...all.map((a) => a.h.since ?? Infinity));
  return <section class="card used" aria-label="Usage over time">
    <div class="used-head"><h2>Over time</h2>
      <Segmented label="Show" value={what} options={[["tokens", "Tokens"], ["cost", "Cost"]]} onChange={setWhat} />
      <Segmented label="Split by" value={by} options={[["who", "Agents"], ["model", "Models"]]} onChange={setBy} />
      <Segmented label="Time" value={String(range)} options={RANGES.map((n): [string, string] => [String(n), `${n}d`])} onChange={(v) => setRange(Number(v) as Range)} /></div>
    <dl class="used-sums">
      <div><dt>Tokens</dt><dd>{short.format(tokens(total))}</dd><span>{short.format(total.input)} read, {short.format(total.output)} written</span></div>
      <div><dt>From cache</dt><dd>{short.format(total.cached)}</dd><span>Read again, much cheaper</span></div>
      <div><dt>Estimated cost</dt><dd>{money(total.cost)}</dd><span>{total.unpriced ? `Without ${short.format(total.unpriced)} tokens of unknown price` : "At API prices"}</span></div>
    </dl>
    <Plot label={`${what === "cost" ? "Estimated cost" : "Tokens"} per day for the last ${range} days, by ${by === "who" ? "agent" : "model"}. ${what === "cost" ? money(total.cost) : short.format(tokens(total)) + " tokens"} in all.`} height={H} count={range} x={x}
      tip={(i) => { const c = columns[i]!; return <><b>{say(c.sum)}</b> <span>{date(c.day)}</span>{[...c.parts].sort((a, b) => value(b.u) - value(a.u)).slice(0, 8).map((p) => <div class="used-tip" key={p.name}><i class={"used-key u" + p.color} /><span class="truncate">{p.name}</span><span>{say(p.u)}</span></div>)}</>; }}>
      {(w, at) => { const bw = Math.max(2, Math.min(24, slot(w) - 2)); return <>
        {scale.map((v) => <g key={v}><line class="lc-grid" x1={left} x2={w - right} y1={y(v)} y2={y(v)} /><text class="lc-axis" x={left - 6} y={y(v) + 4} text-anchor="end">{axis(v)}</text></g>)}
        {at !== null && <rect class="used-on" x={x(at, w) - slot(w) / 2} y={up} width={slot(w)} height={down - up} />}
        {columns.map((c, i) => { let base = 0; const l = x(i, w) - bw / 2; return <g key={c.day}>{c.parts.map((p, k) => {
          const from = y(base), to = y(base += value(p.u)), last = c.parts.slice(k + 1).every((q) => value(q.u) / top * (down - up) < 2.5), h = from - to - (k ? 2 : 0); // a gap between two parts
          if (h < .5) return null;
          const b = to + h, r = last ? Math.min(4, bw / 2, h) : 0;
          return <path key={p.name} class={"used-bar u" + p.color} d={`M${l} ${b}V${to + r}Q${l} ${to} ${l + r} ${to}H${l + bw - r}Q${l + bw} ${to} ${l + bw} ${to + r}V${b}Z`} />;
        })}</g>; })}
        <text class="lc-axis" x={left} y={H - 6}>{date(first)}</text><text class="lc-axis" x={w - right} y={H - 6} text-anchor="end">Today</text>
      </>; }}
    </Plot>
    <ul class="used-list" aria-label={by === "who" ? "By agent" : "By model"}>{rows.map(({ s, u }) => <li key={s.id}>
      <i class={"used-key u" + s.color} /><span class="truncate" title={s.name}>{s.name}</span><span class="used-track"><i class={"u" + s.color} style={{ width: Math.max(value(u) ? 1 : 0, value(u) / max * 100) + "%" }} /></span>
      <span class="used-n">{short.format(tokens(u))}</span><span class="used-n">{u.cost || !u.unpriced ? money(u.cost) : "–"}</span></li>)}</ul>
    {chats.length > 0 && <><h3>Your chats that used most</h3><ul class="used-list used-chats">{chats.map((c) => <Chat key={c.dev.id + c.thread} c={c} />)}</ul></>}
    <Table head={["Day", "Tokens", "From cache", "Cost"]} rows={columns.filter((c) => c.sum.replies || c.parts.length).map((c) => [date(c.day), short.format(tokens(c.sum)), short.format(c.sum.cached), money(c.sum.cost)]).reverse()} />
    <p class="faint small">Cost is an estimate: what your coding agents report, or list prices of the API. A subscription covers it.{since < Infinity && ` Counted since ${new Date(since).toLocaleDateString(undefined, { month: "short", day: "numeric" })}.`}{old.length > 0 && ` Not counted until updated: ${old.map((d) => d.name).join(", ")}.`}</p>
  </section>;
}
function Chat({ c }: { c: UsedChat & { dev: Dev } }) {
  return <li><span class="truncate" title={c.title}>{c.open ? <a href={href(["c", c.dev.id, c.ws, c.thread])}>{c.title}</a> : <span class="faint">{c.title}</span>}</span><span class="used-n">{short.format(tokens(c))}</span><span class="used-n">{c.cost || !c.unpriced ? money(c.cost) : "–"}</span></li>;
}
