import { randomBytes } from "node:crypto";
import { WIDGET_LIMITS as W, clampHeight } from "../../../shared/widget.ts";
import { ApiError, bad, spend, type Capability, type Session } from "../types.ts";

/**
 * Widgets: the agent writes a small page (HTML, CSS, JavaScript), the dashboard runs it in a sandboxed frame under the reply, and what the
 * person does in it comes back here as events. The frame has no access to Doroko and no network; inside it `doroko.send(value)` sends an event,
 * `doroko.data` / `doroko.onData(fn)` read the data the agent gives it, and `doroko.chart` / `doroko.table` draw in Doroko's style.
 * While the reply runs, events wait here for the agent (widget.events); afterwards they start the next message in the conversation.
 */
type Live = { session: Session; title: string; events: { seq: number; at: number; data: unknown }[]; seq: number; waiters: Set<() => void> };
const widgets = new Map<string, Live>();
const MAX_WAIT_S = 100, DEFAULT_WAIT_S = 60;

/** An event from the dashboard. True when an agent session holds the widget (it reads it with widget.events); false when nobody is listening. */
export function deliver(thread: string, id: string, json: string): boolean {
  const w = widgets.get(id);
  if (!w || w.session.thread !== thread) return false;
  let data: unknown;
  try { data = JSON.parse(json); } catch { data = json; }
  w.events.push({ seq: ++w.seq, at: Date.now(), data });
  if (w.events.length > W.events) w.events.shift();
  for (const f of w.waiters) f();
  w.waiters.clear();
  return true;
}

const json = (v: unknown, name: string) => {
  if (v === undefined) return undefined;
  const s = JSON.stringify(v);
  if (s.length > W.data) throw bad(`"${name}" is larger than ${W.data} characters of JSON`);
  return s;
};
const mine = (s: Session, id: string) => {
  const w = widgets.get(id);
  if (!w || w.session !== s) throw new ApiError(404, "unknown widget (only the ones this reply showed)");
  return w;
};

const DATA = { name: "data", type: "object", desc: "JSON object the widget reads as doroko.data (and gets in doroko.onData when it changes)." } as const;

export function showWidget(s: Session, i: Record<string, any>) {
  if (!s.hooks.widget) throw new ApiError(409, "Widgets are only shown in a chat.");
  const id = randomBytes(8).toString("hex"), data = json(i.data, "data");
  if (i.html.length > W.html) throw bad(`widget exceeds ${W.html} characters, shorten the scene or move values into data`);
  spend(s, "widgets", W.perTurn, "widgets");
  widgets.set(id, { session: s, title: i.title, events: [], seq: 0, waiters: new Set() });
  s.hooks.widget({ id, title: i.title, html: i.html, ...(data ? { data } : {}), ...(i.height ? { height: clampHeight(i.height) } : {}) });
  s.logger?.info(`bridge: widget ${id} shown in conversation ${s.thread}`);
  return { id };
}

export const widget: Capability = {
  id: "widget", base: "/widget", section: "Reach the person", title: "Show an interactive widget",
  summary: "Write a small page (HTML, CSS, JS) that shows in your reply: charts, tables, forms, calculators, previews. What the person does in it comes back to you.",
  modes: ["chat"],
  use: [
    "Showing data visually: a chart, a table to sort, a diagram, a before/after.",
    "Getting structured input that buttons cannot: a form, a slider, picking items from a list, arranging things.",
    "Letting the person try something: a calculator, a colour or layout preview, a regex tester.",
  ],
  avoid: ["Plain answers: write text.", "One question with a few answers: use ask.", "Anything needing the network or files: the widget has neither."],
  rules: [
    `The page is at most ${W.html} characters, data at most ${W.data} characters of JSON, and at most ${W.perTurn} widgets per reply.`,
    "It runs in a sandbox: no network (no fetch, no external scripts, styles, fonts or images; use inline SVG or data: URLs), no cookies or storage, no popups, no forms that submit. Everything must be inline.",
    "Inside the page: doroko.send(value) sends JSON (at most 8000 characters) to you, doroko.data is your data, doroko.onData(fn) runs when you update it, doroko.chart(el, spec) and doroko.table(el, rows) draw in Doroko's style, and CSS variables (--bg, --surface, --text, --text-2, --border, --accent, --ok, --warn, --danger, --c1 to --c6) match the dashboard theme. Buttons, inputs and tables are already styled.",
    "The page cannot touch the dashboard around it: window.parent, window.top, window.frameElement and their document are cross-origin and throw \"Blocked a frame with origin 'null'\". Never measure or resize the frame yourself; the height follows the content automatically. Talk to the dashboard only with doroko.send.",
    "Events reach you while this reply runs (widget.events); after it ends, an event starts the next message in the conversation, so a widget can keep the conversation going.",
    `The dashboard passes on at most ${W.burst} events per 10 seconds per widget: send on clicks and submits, not on every keystroke.`,
  ],
  related: ["visual", "ask", "notify"],
  example: {
    action: "widget.show",
    input: {
      title: "Pick a plan",
      html: `<div id="c"></div><button id="go">Use the cheapest</button><script>doroko.chart(document.getElementById("c"),{type:"bar",labels:doroko.data.plans.map(p=>p.name),series:[{name:"$/month",values:doroko.data.plans.map(p=>p.price)}]});document.getElementById("go").onclick=()=>doroko.send({choice:"cheapest"})</script>`,
      data: { plans: [{ name: "Basic", price: 5 }, { name: "Pro", price: 12 }] },
    },
  },
  actions: [
    {
      name: "show", method: "POST", path: "", mcp: "doroko_widget",
      summary: "Show a widget under your reply.",
      input: [
        { name: "title", type: "string", required: true, max: W.title, desc: "Shown above it." },
        { name: "html", type: "text", required: true, max: W.html, desc: "The page: HTML with inline <style> and <script>. A fragment or a whole document." },
        DATA,
        { name: "height", type: "integer", min: W.minHeight, maxValue: W.maxHeight, desc: "Height to start with, in pixels; it then grows or shrinks to fit its content." },
      ],
      answer: `{"id"}: keep it to update the widget or read its events.`,
      run: showWidget,
    },
    {
      name: "update", method: "POST", path: "/{id}",
      summary: "Change a widget: new data (it gets doroko.onData, keeping its state), or a new page or title (it starts again).",
      input: [
        { name: "id", type: "id", required: true, in: "path", desc: "The widget's id." },
        DATA,
        { name: "html", type: "text", max: W.html, desc: "A new page." },
        { name: "title", type: "string", max: W.title, desc: "A new title." },
      ],
      answer: `{"ok": true}`,
      run(s, i) {
        const w = mine(s, i.id), data = json(i.data, "data");
        if (data === undefined && !i.html && !i.title) throw bad("give data, html or title");
        if (i.title) w.title = i.title;
        s.hooks.widget?.({ id: i.id, ...(i.title ? { title: i.title } : {}), ...(i.html ? { html: i.html } : {}), ...(data !== undefined ? { data } : {}) });
        return { ok: true };
      },
    },
    {
      name: "events", method: "GET", path: "/{id}/events", mcp: "doroko_widget_events",
      summary: "What the person did in a widget: the events after `after`, waiting up to ~100 s for one.",
      input: [
        { name: "id", type: "id", required: true, in: "path", desc: "The widget's id." },
        { name: "after", type: "integer", min: 0, maxValue: 1e9, in: "query", desc: "The last seq you saw (default 0: all kept events)." },
        { name: "wait", type: "integer", min: 0, maxValue: MAX_WAIT_S, in: "query", desc: `Seconds to wait when there is nothing new (default ${DEFAULT_WAIT_S}).` },
      ],
      answer: `{"events": [{"seq", "at", "data"}], "last": seq}. Empty after waiting: nothing happened yet; call again (with after = last) to keep waiting.`,
      async run(s, i) {
        const w = mine(s, i.id), after = i.after ?? 0;
        const fresh = () => w.events.filter((e) => e.seq > after);
        if (!fresh().length && (i.wait ?? DEFAULT_WAIT_S) > 0) {
          await new Promise<void>((resolve) => {
            const done = () => { clearTimeout(t); w.waiters.delete(done); resolve(); };
            const t = setTimeout(done, (i.wait ?? DEFAULT_WAIT_S) * 1000);
            w.waiters.add(done);
          });
        }
        return { events: fresh(), last: w.seq };
      },
    },
  ],
  onClose(s) {
    for (const [id, w] of widgets) if (w.session === s) { for (const f of w.waiters) f(); widgets.delete(id); }
  },
};
