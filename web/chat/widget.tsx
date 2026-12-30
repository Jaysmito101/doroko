import { VISUAL_FRAME, WIDGET_FRAME } from "../build.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Block } from "../../shared/agentchat.ts";
import { VISUAL_MARKER, WIDGET_LIMITS, clampHeight } from "../../shared/widget.ts";
import { rpc, toast } from "../api.ts";
import { Icon } from "../icons.tsx";
import { IconButton, Sheet } from "../ui.tsx";
import { CodeBlock } from "./Markdown.tsx";
import { lazy } from "../lazy.tsx";
import { readGuide } from "./guide.ts";
import type { FileLink } from "./steps.tsx";

const GuideCard = lazy(() => import("./CodeGuide.tsx").then((m) => m.GuideCard));

type W = Extract<Block, { k: "widget" }>;
const THEME = ["--bg", "--surface", "--surface-2", "--text", "--text-2", "--text-3", "--border", "--border-strong", "--accent", "--accent-fg", "--ok", "--warn", "--danger", "--mark-1", "--mark-2", "--mark-3", "--mark-4"];

/** The dashboard's colours, for the widget (it cannot read them itself: it has an opaque origin). */
function theme() {
  const cs = getComputedStyle(document.documentElement), vars: Record<string, string> = {};
  for (const k of THEME) { const v = cs.getPropertyValue(k).trim(); if (v) vars[k] = v; }
  Object.assign(vars, { "--c1": vars["--accent"] ?? "", "--c2": vars["--mark-2"] ?? "", "--c3": vars["--mark-1"] ?? "", "--c4": vars["--mark-3"] ?? "", "--c5": vars["--warn"] ?? "", "--c6": vars["--danger"] ?? "" });
  return { vars, scheme: cs.colorScheme.includes("dark") ? "dark" : "light" };
}

/**
 * One widget, running in a sandboxed frame (server/widgetframe.ts): an opaque origin with no network and no access to Doroko. It only talks
 * to us by messages, which are checked: they must come from its own frame, be of a known kind and size, and events are rate limited.
 */
function Frame({ b, threadId, devId, full }: { b: W; threadId: string; devId: string; full?: boolean }) {
  const ref = useRef<HTMLIFrameElement>(null), ready = useRef(false), recent = useRef<number[]>([]);
  const [h, setH] = useState(clampHeight(b.height));
  const [status, setStatus] = useState(""), [error, setError] = useState("");
  const data = useRef(b.data); data.current = b.data;
  useLayoutEffect(() => {
    const on = async (e: MessageEvent) => {
      const win = ref.current?.contentWindow, m = e.data;
      if (!win || e.source !== win || !m || typeof m !== "object") return;
      if (m.t === "ready") { ready.current = true; win.postMessage({ t: "theme", ...theme() }, "*"); win.postMessage({ t: "render", html: b.html, data: data.current ?? "null" }, "*"); }
      else if (m.t === "height") setH(clampHeight(m.h));
      else if (m.t === "error" && typeof m.message === "string") setError(m.message.slice(0, 300));
      else if (m.t === "event" && typeof m.data === "string" && m.data.length <= WIDGET_LIMITS.event) {
        const now = Date.now();
        recent.current = recent.current.filter((t) => now - t < 10_000);
        if (recent.current.length >= WIDGET_LIMITS.burst) { setStatus("Too many events: slow down"); return; }
        recent.current.push(now);
        try { const r = await rpc<{ to: string }>(devId, "chat.widget", { thread: threadId, widget: b.id, data: m.data }); setStatus(r.to === "agent" ? "Sent to the agent" : "Sent as a new message"); }
        catch (err) { toast((err as Error).message, true); }
      }
    };
    addEventListener("message", on);
    return () => removeEventListener("message", on);
  }, [b.html, b.id, threadId, devId]);
  useEffect(() => { if (ready.current) ref.current?.contentWindow?.postMessage({ t: "data", data: b.data ?? "null" }, "*"); }, [b.data]);
  return <>
    <iframe ref={ref} class={"widget-frame" + (full ? " full" : "")} src={b.html.startsWith(VISUAL_MARKER) ? VISUAL_FRAME : WIDGET_FRAME} sandbox="allow-scripts" referrerpolicy="no-referrer" loading="lazy" title={b.title} height={full ? undefined : h} />
    {(status || error) && <p class={"widget-status xs" + (error ? " err-text" : " faint")}>{error ? `Widget error: ${error}` : status}</p>}
  </>;
}

/** A widget in a reply: its frame, and buttons for its code and a larger view. A new page from the agent starts it again. */
export function WidgetCard({ b, threadId, devId, root, link }: { b: W; threadId: string; devId: string; root?: string; link?: FileLink }) {
  const [code, setCode] = useState(false), [full, setFull] = useState(false);
  const guide = useMemo(() => readGuide(b.html), [b.html]);
  if (guide) return <GuideCard key={b.html} guide={guide} title={b.title} root={root} link={link} />;
  return (
    <div class="widget">
      <div class="widget-head">
        <Icon name={b.html.startsWith(VISUAL_MARKER) ? "play" : "sidebar"} size={14} /><b class="truncate">{b.title}</b>
        <IconButton icon="file" label={code ? "Hide the code" : "Show the code"} aria-pressed={code} onClick={() => setCode(!code)} />
        <IconButton icon="maximize" label="Open large" onClick={() => setFull(true)} />
      </div>
      {code ? <CodeBlock lang="html" text={b.html} /> : <Frame key={b.html} b={b} threadId={threadId} devId={devId} />}
      {full && <Sheet title={b.title} large onClose={() => setFull(false)}><Frame key={b.html} b={b} threadId={threadId} devId={devId} full /></Sheet>}
    </div>
  );
}
