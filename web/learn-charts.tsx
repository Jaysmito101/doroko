import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { MentorHunt } from "../shared/agentchat.ts";
import type { Point, Progress } from "../shared/learner.ts";
import { Disclosure } from "./ui.tsx";

/** The Learning page's charts: plain SVG in one colour, sized in real pixels so text and marks never stretch. */
export const shortDay = (at: number) => at ? new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "Earlier";

function useWidth() {
  const ref = useRef<HTMLDivElement>(null), [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.floor(el.clientWidth)));
    ro.observe(el); setW(Math.floor(el.clientWidth));
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** A plot whose nearest mark is picked with the pointer or the arrow keys, and described in a small box above it. */
export function Plot({ label, height, count, x, tip, children }: {
  label: string; height: number; count: number; x: (i: number, w: number) => number; tip: (i: number) => ComponentChildren;
  children: (w: number, at: number | null) => ComponentChildren;
}) {
  const [ref, w] = useWidth(), [at, setAt] = useState<number | null>(null);
  const on = at !== null && at < count ? at : null;
  const near = (px: number) => { let best = 0; for (let i = 1; i < count; i++) if (Math.abs(x(i, w) - px) < Math.abs(x(best, w) - px)) best = i; return best; };
  return <div class="lc" ref={ref} style={{ height: height + "px" }}>
    {w > 0 && <svg width={w} height={height} role="img" aria-label={label} tabIndex={0}
      onPointerMove={(e) => setAt(near(e.clientX - e.currentTarget.getBoundingClientRect().left))} onPointerDown={(e) => setAt(near(e.clientX - e.currentTarget.getBoundingClientRect().left))}
      onPointerLeave={(e) => { if (e.pointerType === "mouse") setAt(null); }} onBlur={() => setAt(null)}
      onKeyDown={(e) => { const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0; if (d) { e.preventDefault(); setAt(Math.max(0, Math.min(count - 1, (on ?? (d > 0 ? -1 : count)) + d))); } }}>
      {children(w, on)}
    </svg>}
    {on !== null && w > 0 && <div class="lc-tip" role="status" style={{ left: Math.max(0, Math.min(w - 210, x(on, w) - 105)) + "px" }}>{tip(on)}</div>}
  </div>;
}

/** The average of a result and the four before it. */
export const rolling = (v: number[]) => v.map((_, i) => { const l = v.slice(Math.max(0, i - 4), i + 1); return l.reduce((a, b) => a + b, 0) / l.length; });
const path = (pts: [number, number][]) => pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join("");

const SHOWN = 60;
/** Every result as a mark (a dot for an answer, a diamond for a bug) and their moving average as the line. */
export function ScoreChart({ results }: { results: Progress["results"] }) {
  const all = rolling(results.map((r) => r.value)), list = results.slice(-SHOWN), avg = all.slice(-SHOWN), n = list.length;
  const H = 168, top = 14, bottom = H - 26, left = 22, right = 34;
  const x = (i: number, w: number) => n === 1 ? (left + w - right) / 2 : left + 8 + (i * (w - left - right - 16)) / (n - 1);
  const y = (v: number) => bottom - ((v - 1) / 4) * (bottom - top);
  return <figure class="lc-fig">
    <Plot label={`Your last ${n} results, from 1 to 5. The average of the latest five is ${avg[n - 1]!.toFixed(1)}.`} height={H} count={n} x={x}
      tip={(i) => <><b>{list[i]!.value} of 5</b> <span>average {avg[i]!.toFixed(1)}</span><div class="truncate">{list[i]!.label}</div><span>{list[i]!.bug ? "Bug" : "Answer"} · {shortDay(list[i]!.at)}</span></>}>
      {(w, at) => <>
        {[1, 2, 3, 4, 5].map((v) => <g key={v}><line class="lc-grid" x1={left} x2={w - right} y1={y(v)} y2={y(v)} /><text class="lc-axis" x={left - 8} y={y(v) + 4} text-anchor="end">{v}</text></g>)}
        {at !== null && <line class="lc-cross" x1={x(at, w)} x2={x(at, w)} y1={top} y2={bottom} />}
        {n > 1 && <path class="lc-line" d={path(avg.map((v, i) => [x(i, w), y(v)]))} />}
        {list.map((r, i) => { const cx = x(i, w), cy = y(r.value), s = at === i ? 6 : 4;
          return r.bug ? <rect key={i} class="lc-mark" x={cx - s} y={cy - s} width={s * 2} height={s * 2} transform={`rotate(45 ${cx} ${cy})`} /> : <circle key={i} class="lc-mark" cx={cx} cy={cy} r={s} />; })}
        <text class="lc-value" x={x(n - 1, w) + 10} y={y(avg[n - 1]!) + 4}>{avg[n - 1]!.toFixed(1)}</text>
        <text class="lc-axis" x={left} y={H - 6}>{shortDay(list[0]!.at)}</text>
        {n > 1 && <text class="lc-axis" x={w - right} y={H - 6} text-anchor="end">{shortDay(list[n - 1]!.at)}</text>}
      </>}
    </Plot>
    <figcaption class="lc-legend">
      <span><svg width="10" height="10" aria-hidden="true"><circle class="lc-mark" cx="5" cy="5" r="4" /></svg>Answer</span>
      <span><svg width="12" height="12" aria-hidden="true"><rect class="lc-mark" x="3" y="3" width="6" height="6" transform="rotate(45 6 6)" /></svg>Bug</span>
      <span><svg width="16" height="10" aria-hidden="true"><line class="lc-line" x1="0" x2="16" y1="5" y2="5" /></svg>Average of the last 5</span>
    </figcaption>
    <Table head={["Date", "What", "Kind", "Result"]} rows={list.map((r) => [shortDay(r.at), r.label, r.bug ? "Bug" : "Answer", `${r.value} of 5`]).reverse()} />
  </figure>;
}

export const HINTS = ["No hints", "An area", "The place", "Nearly told", "Told"];
/** How much help each finished bug took: shorter is better. */
export function HintChart({ hunts }: { hunts: MentorHunt[] }) {
  const list = hunts.slice(-30), n = list.length, H = 132, top = 12, bottom = H - 26, left = 74, right = 8;
  const slot = (w: number) => Math.min(44, (w - left - right) / n), x = (i: number, w: number) => left + slot(w) * (i + .5);
  const y = (v: number) => bottom - (v / 4) * (bottom - top);
  return <figure class="lc-fig">
    <Plot label={`Hints needed for your last ${n} bugs. Lower is better.`} height={H} count={n} x={x}
      tip={(i) => <><b>{HINTS[list[i]!.hints]}</b> <span>{list[i]!.rating ? `${list[i]!.rating} of 5` : ""}</span><div class="truncate">{list[i]!.topic}</div><span>{shortDay(list[i]!.at)}</span></>}>
      {(w, at) => <>
        {HINTS.map((h, v) => <g key={h}><line class="lc-grid" x1={left} x2={w - right} y1={y(v)} y2={y(v)} /><text class="lc-axis" x={left - 8} y={y(v) + 4} text-anchor="end">{h}</text></g>)}
        {list.map((h, i) => { const bw = Math.max(3, Math.min(20, slot(w) - 2)), l = x(i, w) - bw / 2, t = y(h.hints), r = Math.min(4, bw / 2);
          return h.hints ? <path key={i} class={"lc-mark lc-bar" + (at === i ? " on" : "")} d={`M${l} ${bottom}V${t + r}Q${l} ${t} ${l + r} ${t}H${l + bw - r}Q${l + bw} ${t} ${l + bw} ${t + r}V${bottom}Z`} />
            : <circle key={i} class="lc-mark" cx={x(i, w)} cy={bottom} r={at === i ? 6 : 4} />; })}
        <text class="lc-axis" x={left} y={H - 6}>{shortDay(list[0]!.at)}</text>
        {n * slot(w) > 120 && <text class="lc-axis" x={left + n * slot(w)} y={H - 6} text-anchor="end">{shortDay(list[n - 1]!.at)}</text>}
      </>}
    </Plot>
    <Table head={["Date", "Bug", "Help", "Result"]} rows={list.map((h) => [shortDay(h.at), h.topic, HINTS[h.hints]!, h.rating ? `${h.rating} of 5` : ""]).reverse()} />
  </figure>;
}

export function Table({ head, rows }: { head: string[]; rows: string[][] }) {
  return <Disclosure title="Show as a table" flat><div class="lc-table"><table>
    <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
    <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
  </table></div></Disclosure>;
}

/** The shape of the last results, for a row in a list. The number beside it says the rest. */
export function Spark({ points }: { points: Point[] }) {
  const v = rolling(points.map((p) => p.value)).slice(-20), W = 84, H = 24;
  if (v.length < 2) return <span class="lc-spark" />;
  const pts = v.map((n, i): [number, number] => [4 + (i * (W - 8)) / (v.length - 1), H - 4 - ((n - 1) / 4) * (H - 8)]), end = pts[pts.length - 1]!;
  return <svg class="lc-spark" width={W} height={H} aria-hidden="true"><path class="lc-line" d={path(pts)} /><circle class="lc-mark" cx={end[0]} cy={end[1]} r={4} /></svg>;
}

const DAY = 86_400_000;
/** The start of a day, `back` days ago, in local time (also across a clock change). */
const dayStart = (now: Date, back: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime();
/** One square per day, a column per week, darker with more recorded. */
export function Activity({ times }: { times: number[] }) {
  const [ref, w] = useWidth(), now = new Date(), weekday = (now.getDay() + 6) % 7;
  const cell = 13, weeks = Math.max(4, Math.min(53, Math.floor((w - 34) / cell)));
  const days = new Map<number, number>();
  for (const t of times) { const d = new Date(t), k = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); days.set(k, (days.get(k) ?? 0) + 1); }
  const total = [...days].filter(([k]) => k > now.getTime() - weeks * 7 * DAY);
  return <div ref={ref} class="lc-activity">
    {w > 0 && <svg width={34 + weeks * cell} height={7 * cell + 16} role="img" aria-label={`Active on ${total.length} of the last ${weeks * 7} days.`}>
      {["Mon", "Wed", "Fri"].map((d, i) => <text key={d} class="lc-axis" x={0} y={16 + i * 2 * cell + 11}>{d}</text>)}
      {Array.from({ length: weeks }, (_, c) => { const first = new Date(dayStart(now, (weeks - 1 - c) * 7 + weekday));
        return <g key={c}>
          {first.getDate() <= 7 && <text class="lc-axis" x={34 + c * cell} y={10}>{first.toLocaleDateString(undefined, { month: "short" })}</text>}
          {Array.from({ length: 7 }, (_, r) => { const back = (weeks - 1 - c) * 7 + weekday - r; if (back < 0) return null;
            const k = dayStart(now, back), n = days.get(k) ?? 0;
            return <rect key={r} class={"lc-day d" + (n > 9 ? 4 : n > 5 ? 3 : n > 2 ? 2 : n ? 1 : 0)} x={34 + c * cell} y={16 + r * cell} width={cell - 2} height={cell - 2} rx={2}><title>{`${shortDay(k)}: ${n || "nothing"} recorded`}</title></rect>; })}
        </g>; })}
    </svg>}
    <span class="lc-legend">Less {[0, 1, 2, 3, 4].map((n) => <svg key={n} width="12" height="12" aria-hidden="true"><rect class={"lc-day d" + n} width="12" height="12" rx="2" /></svg>)} More</span>
  </div>;
}
