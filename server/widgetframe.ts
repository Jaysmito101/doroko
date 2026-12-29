import { readFileSync } from "node:fs";

/**
 * The page every widget runs in (GET /widget-frame). The dashboard frames it with sandbox="allow-scripts" and posts it the widget's code.
 *
 * Isolation, belt and braces: the response's own CSP carries `sandbox allow-scripts`, so even opened directly it gets an opaque origin; with
 * no allow-same-origin it can never read Doroko's cookies, storage or DOM, nor call its API. `connect-src 'none'` and no external sources mean
 * no network at all (no fetch, beacons, external scripts, styles, fonts or images), so it cannot send what it sees anywhere but back to the
 * dashboard, which checks every message. No forms, popups or top navigation are allowed. Only the dashboard (same origin) may frame it.
 * The static web app (scripts/build-web.ts) has this page as a file, on a host that sends no such header: there the rules are in the page
 * itself, only the iframe's own attribute sandboxes it, and it does nothing at all unless it is (its origin is then opaque, "null"). So
 * another site that frames or opens it cannot run anything as this origin.
 * It is static and holds nothing secret; everything the widget is comes from the dashboard after the frame says it is ready.
 */
const FRAME_RULES = [
  "default-src 'none'", "script-src 'unsafe-inline' 'unsafe-eval'", "style-src 'unsafe-inline'",
  "img-src data: blob:", "font-src data:", "media-src data: blob:", "connect-src 'none'", "form-action 'none'", "base-uri 'none'",
];
export const WIDGET_FRAME_CSP = ["sandbox allow-scripts", ...FRAME_RULES, "frame-ancestors 'self'"].join("; ");

const HOST = String.raw`(() => {
  "use strict";
  if (self.origin !== "null") return;
  const P = window.parent, post = (m) => P.postMessage(m, "*");
  let data = null, started = false;
  const listeners = [];
  const parse = (s) => { if (typeof s !== "string") return null; try { return JSON.parse(s); } catch { return null; } };
  const fail = (e) => post({ t: "error", message: String((e && e.message) || e).slice(0, 300) });
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const fmt = (n) => (Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(1) + "M" : Math.abs(n) >= 1e4 ? Math.round(n / 1e3) + "k" : String(Math.round(n * 100) / 100));

  /** A bar or line chart as SVG: { type: "bar" | "line", labels: [...], series: [{ name, values: [...] }], height?, unit? } */
  function chart(el, spec) {
    const s = spec || {}, labels = (s.labels || []).map(String), series = (s.series || []).filter((x) => x && Array.isArray(x.values));
    const W = Math.max(280, el.clientWidth || 560), H = s.height || 220, L = 44, B = 26, T = 10, R = 8, w = W - L - R, h = H - T - B;
    const all = series.flatMap((x) => x.values.map(Number).filter(Number.isFinite));
    const max = Math.max(0, ...all), min = Math.min(0, ...all), span = max - min || 1, y = (v) => T + h - ((v - min) / span) * h;
    const n = Math.max(1, labels.length || Math.max(...series.map((x) => x.values.length), 0)), step = w / n;
    let g = "";
    for (let i = 0; i <= 4; i++) { const v = min + (span * i) / 4; g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v) + '" y2="' + y(v) + '" class="grid"/><text x="' + (L - 6) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + esc(fmt(v)) + "</text>"; }
    labels.forEach((t, i) => { if (n <= 12 || i % Math.ceil(n / 12) === 0) g += '<text x="' + (L + step * i + step / 2) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(t.length > 10 ? t.slice(0, 9) + "…" : t) + "</text>"; });
    series.forEach((ser, k) => {
      const c = "var(--c" + ((k % 6) + 1) + ")";
      if (s.type === "line") {
        const pts = ser.values.map((v, i) => (L + step * i + step / 2) + "," + y(Number(v) || 0)).join(" ");
        g += '<polyline points="' + pts + '" fill="none" stroke="' + c + '" stroke-width="2" stroke-linejoin="round"/>';
        ser.values.forEach((v, i) => { g += '<circle cx="' + (L + step * i + step / 2) + '" cy="' + y(Number(v) || 0) + '" r="3" fill="' + c + '"><title>' + esc((ser.name ? ser.name + ": " : "") + v) + "</title></circle>"; });
      } else {
        const bw = (step * 0.72) / series.length;
        ser.values.forEach((v, i) => { const x = L + step * i + step * 0.14 + bw * k, top = y(Math.max(0, Number(v) || 0)), bot = y(Math.min(0, Number(v) || 0)); g += '<rect x="' + x + '" y="' + top + '" width="' + Math.max(1, bw - 2) + '" height="' + Math.max(1, bot - top) + '" rx="2" fill="' + c + '"><title>' + esc((labels[i] || "") + " " + (ser.name ? ser.name + ": " : "") + v) + "</title></rect>"; });
      }
    });
    const legend = series.length > 1 ? '<div class="legend">' + series.map((x, k) => '<span><i style="background:var(--c' + ((k % 6) + 1) + ')"></i>' + esc(x.name || "series " + (k + 1)) + "</span>").join("") + "</div>" : "";
    el.innerHTML = '<svg class="chart" viewBox="0 0 ' + W + " " + H + '" role="img">' + g + "</svg>" + legend;
    return el;
  }

  /** A table from rows of objects (or arrays, with columns). Click a header to sort. */
  function table(el, rows, columns) {
    const list = Array.isArray(rows) ? rows.slice() : [];
    const cols = columns || (list[0] && !Array.isArray(list[0]) ? Object.keys(list[0]) : (list[0] || []).map((_, i) => "#" + (i + 1)));
    const cell = (r, c, i) => (Array.isArray(r) ? r[i] : r[c]);
    let by = -1, dir = 1;
    const draw = () => {
      if (by >= 0) list.sort((a, b) => { const x = cell(a, cols[by], by), z = cell(b, cols[by], by); return (typeof x === "number" && typeof z === "number" ? x - z : String(x).localeCompare(String(z))) * dir; });
      el.innerHTML = "<table><thead><tr>" + cols.map((c, i) => '<th data-i="' + i + '">' + esc(c) + (by === i ? (dir > 0 ? " ▲" : " ▼") : "") + "</th>").join("") + "</tr></thead><tbody>" +
        list.map((r) => "<tr>" + cols.map((c, i) => "<td>" + esc(cell(r, c, i)) + "</td>").join("") + "</tr>").join("") + "</tbody></table>";
      el.querySelectorAll("th").forEach((th) => { th.onclick = () => { const i = Number(th.dataset.i); dir = by === i ? -dir : 1; by = i; draw(); }; });
    };
    draw();
    return el;
  }

  const api = {
    get data() { return data; },
    onData(fn) { if (typeof fn === "function") listeners.push(fn); },
    send(value) {
      const s = JSON.stringify(value === undefined ? null : value);
      if (s.length > 8000) throw new Error("doroko.send: at most 8000 characters of JSON");
      post({ t: "event", data: s });
    },
    chart, table, escape: esc,
  };
  Object.defineProperty(window, "doroko", { value: Object.freeze(api) });

  /** Put the widget's page in this document and run its scripts in order. */
  function mount(html) {
    const doc = new DOMParser().parseFromString(String(html), "text/html");
    for (const n of [...doc.head.childNodes]) if (n.nodeName !== "BASE") document.head.appendChild(document.importNode(n, true));
    for (const n of [...doc.body.childNodes]) document.body.appendChild(document.importNode(n, true));
    for (const old of [...document.querySelectorAll("script:not(#host)")]) {
      const s = document.createElement("script");
      for (const a of old.attributes) s.setAttribute(a.name, a.value);
      s.textContent = old.textContent;
      old.replaceWith(s);
    }
  }

  let last = 0;
  const size = () => { const h = Math.ceil(document.documentElement.getBoundingClientRect().height); if (h !== last) { last = h; post({ t: "height", h }); } };
  new ResizeObserver(size).observe(document.documentElement);
  // Browser extensions run scripts in this frame too. Reaching for the page around it fails, and is not the widget's error unless it tries that itself.
  let reaches = false;
  const foreign = (e) => !reaches && /Blocked a frame with origin/.test(String((e && e.message) || e));
  addEventListener("error", (e) => { if (!foreign(e.error || e.message)) fail(e.error || e.message); });
  addEventListener("unhandledrejection", (e) => { if (!foreign(e.reason)) fail(e.reason); });
  addEventListener("message", (e) => {
    const m = e.data;
    if (e.source !== P || !m || typeof m !== "object") return;
    if (m.t === "theme" && m.vars && typeof m.vars === "object") {
      for (const [k, v] of Object.entries(m.vars)) if (/^--[a-z0-9-]{1,30}$/.test(k) && typeof v === "string" && v.length < 200) document.documentElement.style.setProperty(k, v);
      if (m.scheme === "dark" || m.scheme === "light") document.documentElement.style.colorScheme = m.scheme;
    } else if (m.t === "render" && !started) {
      started = true; data = parse(m.data); reaches = /\b(window|self|globalThis)\s*\.\s*(parent|top|opener|frames)\b|\b(parent|top|opener)\s*\.\s*(document|location|window|frames)\b/.test(m.html);
      try { mount(m.html); } catch (err) { fail(err); }
      size();
    } else if (m.t === "data") {
      data = parse(m.data);
      for (const fn of listeners) { try { fn(data); } catch (err) { fail(err); } }
    }
  });
  post({ t: "ready" });
})();`;

const CSS = `
:root { --bg: #fff; --surface: #fff; --surface-2: #f0f2f5; --text: #14171c; --text-2: #485160; --text-3: #5c6674; --border: #e1e4ea; --border-strong: #cbd1da;
  --accent: #3550d4; --accent-fg: #fff; --ok: #12724e; --warn: #8f5a08; --danger: #c7323f; --r: 4px;
  --c1: #3550d4; --c2: #0f766e; --c3: #b4532a; --c4: #6d4bc3; --c5: #8f5a08; --c6: #c7323f;
  --font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; --mono: ui-monospace, "Cascadia Code", Menlo, Consolas, monospace; }
* { box-sizing: border-box; }
html, body { margin: 0; background: transparent; }
body { padding: 12px; color: var(--text); font: 14px/1.5 var(--font); overflow-wrap: anywhere; }
h1, h2, h3, h4 { margin: 0 0 8px; line-height: 1.3; } h1 { font-size: 18px; } h2 { font-size: 16px; } h3, h4 { font-size: 14px; }
p { margin: 0 0 8px; } a { color: var(--accent); } code, pre, kbd { font-family: var(--mono); font-size: 12.5px; }
pre { margin: 0 0 8px; padding: 10px; overflow: auto; background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--r); }
button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 34px; padding: 0 14px; border: 1px solid var(--border-strong); border-radius: var(--r);
  background: var(--surface); color: var(--text); font: 500 13px var(--font); cursor: pointer; }
button:hover { background: var(--surface-2); } button.primary, button[type=submit] { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
button:disabled { opacity: .5; cursor: default; }
input, select, textarea { min-height: 34px; padding: 6px 10px; border: 1px solid var(--border-strong); border-radius: var(--r); background: var(--surface); color: var(--text); font: 14px var(--font); }
input[type=checkbox], input[type=radio] { min-height: 0; accent-color: var(--accent); } input[type=range] { padding: 0; accent-color: var(--accent); }
input:focus, select:focus, textarea:focus, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
label { display: block; margin: 0 0 4px; font-size: 13px; color: var(--text-2); }
table { width: 100%; border-collapse: collapse; font-size: 13px; } th, td { padding: 6px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
th { background: var(--surface-2); font-weight: 600; white-space: nowrap; cursor: pointer; user-select: none; }
.muted { color: var(--text-2); } .faint { color: var(--text-3); }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; } .stack > * + * { margin-top: 8px; }
.card { padding: 12px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); }
svg.chart { display: block; width: 100%; height: auto; overflow: visible; } svg.chart text { font: 11px var(--font); fill: var(--text-3); } svg.chart .grid { stroke: var(--border); }
.legend { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 4px; font-size: 12px; color: var(--text-2); } .legend i { display: inline-block; width: 10px; height: 10px; margin-right: 5px; border-radius: 2px; vertical-align: -1px; }
`;

function frame(js = "", css = "", rules = "") {
  return `<!doctype html><html><head><meta charset="utf-8">${rules && `<meta http-equiv="Content-Security-Policy" content="${rules}">`}<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><style>${CSS}${css}</style></head><body><script id="host">${js}\n${HOST}</script></body></html>`;
}

// Ship the pinned browser distribution and its notice only to visual frames. No
// CDN, script fetch, CSP exception or library code in persisted conversations.
const d3File = (path: string) => readFileSync(new URL("../" + path, import.meta.resolve("d3")), "utf8");
const visualAsset = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const player = visualAsset("./visual-player.js") + "\n" + visualAsset("./code-guide.js");
const styles = visualAsset("./visual-player.css") + "\n" + visualAsset("./code-guide.css");
export const WIDGET_FRAME_HTML = frame();
const visualScript = `/* ${d3File("LICENSE")} */\n${d3File("dist/d3.min.js")}\n;${player}`;
export const VISUAL_FRAME_HTML = frame(visualScript, styles);
/** For a host that sends no headers of ours. */
export const FRAME_FILES = { "widget-frame.html": frame("", "", FRAME_RULES.join("; ")), "visual-frame.html": frame(visualScript, styles, FRAME_RULES.join("; ")) };
