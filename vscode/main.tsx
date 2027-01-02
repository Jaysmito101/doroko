import { render, type ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Block as Part, ThreadPoll, ThreadSummary, Turn } from "../shared/agentchat.ts";
import { CHANNEL_AGENT, CHANNEL_WS, isChannel } from "../shared/channel.ts";
import { type Block, type Inline, parseMarkdown, safeHref } from "../web/chat/markdown.ts";
import type { AgentModelCatalog } from "../shared/agentusage.ts";
import type { FromPage, ToPage } from "./extension.ts";
import type { AssistView, Detail, Entry, Key as Setting } from "./suggest.ts";

declare function acquireVsCodeApi(): { postMessage(m: FromPage): void; getState(): any; setState(s: unknown): void };
const host = acquireVsCodeApi();
type Ws = { id: string; name: string; path: string };
type Agent = { id: string; name: string; installed: boolean; sessions: boolean; enabled: boolean };
type Where = { at: "list" } | { at: "new" } | { at: "chat"; id: string } | { at: "assist" };

// ---------- asking Doroko ----------
let next = 1;
const asked = new Map<number, { done: (v: any) => void; fail: (e: Error) => void }>();
const call = <T,>(m: string, p: Record<string, unknown> = {}) => new Promise<T>((done, fail) => { const id = next++; asked.set(id, { done, fail }); host.postMessage({ t: "call", id, m, p }); });
/** Runs now and again while the page is looked at. */
function useTick(f: () => Promise<number | void>, deps: unknown[]) {
  useEffect(() => {
    let on = true, timer: ReturnType<typeof setTimeout>;
    const go = async () => { let ms: number | void = 3000; if (!document.hidden) try { ms = await f(); } catch { /* said elsewhere, tried again */ } if (on) timer = setTimeout(go, ms ?? 3000); };
    void go();
    return () => { on = false; clearTimeout(timer); };
  }, deps);
}
const ago = (t: number) => { const m = Math.max(0, Math.round((Date.now() - t) / 60_000)); return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`; };

// ---------- small parts ----------
const ICONS = { down: "m4 6 4 4 4-4", back: "M10 3 5 8l5 5", hash: "M6 2 5 14M11 2l-1 12M2.5 5.5h11M2.5 10.5h11", send: "M8 13V3M4 7l4-4 4 4", stop: "M4.5 4.5h7v7h-7z", check: "m3 8.5 3 3 7-7", x: "m4 4 8 8M12 4l-8 8", warn: "M8 2.5 14 13H2zM8 6.5v3M8 11v.4", dash: "M4 8h8", pen: "m3 13 1-3 7-7 2 2-7 7z", out: "M9 3h4v4M13 3 7.500 8.500M11 9v4H3V5h4", search: "M11 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM10 10l3.5 3.5" };
const Icon = ({ n, c = "" }: { n: keyof typeof ICONS; c?: string }) => <svg class={"icon " + c} viewBox="0 0 16 16" aria-hidden="true"><path d={ICONS[n]} /></svg>;
/** A part that folds, as in the editor's own side bar. It stays as it was left. */
function Fold({ id, title, note, children }: { id: string; title: string; note?: ComponentChildren; children: ComponentChildren }) {
  const [shut, setShut] = useState<boolean>(!!host.getState()?.shut?.[id]);
  return <section>
    <button class="fold" aria-expanded={!shut} onClick={() => { const s = host.getState() ?? {}; host.setState({ ...s, shut: { ...s.shut, [id]: !shut } }); setShut(!shut); }}><Icon n="down" c={shut ? "shut" : ""} /><span class="title">{title}</span>{note !== undefined && <span class="dim">{note}</span>}</button>
    {!shut && children}
  </section>;
}

// ---------- text ----------
/** A file as agents name it: with a folder or a line, or an ending; no spaces. */
const isRef = (s: string) => s.length < 200 && !/:\/\//.test(s) && /^(?:\.\/)?(?:[\w@.+-]+[\\/])*[\w@.+-]*\.[A-Za-z]\w{0,9}(?::\d+(?:[:-]\d+)?)?$/.test(s);
function Words({ c, root }: { c: Inline[]; root?: string }) {
  return <>{c.map((x, i): ComponentChildren => {
    switch (x.t) {
      case "text": return x.s;
      case "code": return root && isRef(x.s) ? <button key={i} class="ref" title="Open this file" onClick={() => host.postMessage({ t: "file", root, ref: x.s })}>{x.s}</button> : <code key={i}>{x.s}</code>;
      case "b": return <strong key={i}><Words c={x.c} root={root} /></strong>;
      case "i": return <em key={i}><Words c={x.c} root={root} /></em>;
      case "s": return <s key={i}><Words c={x.c} root={root} /></s>;
      case "a": { const to = safeHref(x.href); return to ? <a key={i} href={to} title={to}><Words c={x.c} root={root} /></a> : <Words key={i} c={x.c} root={root} />; }
      case "file": return root ? <button key={i} class="ref" onClick={() => host.postMessage({ t: "file", root, ref: x.path })}><Words c={x.c} /></button> : <Words key={i} c={x.c} />;
      case "img": return <span key={i} class="dim">[Picture: {x.alt || x.path}]</span>;
      case "br": return <br key={i} />;
    }
  })}</>;
}
function Blocks({ all, root }: { all: Block[]; root?: string }) {
  return <>{all.map((b, i) => {
    switch (b.t) {
      case "p": return <p key={i}><Words c={b.c} root={root} /></p>;
      case "h": return <h3 key={i}><Words c={b.c} root={root} /></h3>;
      case "code": return <pre key={i}><code>{b.text}</code></pre>;
      case "quote": return <blockquote key={i}><Blocks all={b.c} root={root} /></blockquote>;
      case "hr": return <hr key={i} />;
      case "list": { const items = b.items.map((x, n) => <li key={n}><Blocks all={x} root={root} /></li>); return b.ordered ? <ol key={i} start={b.start}>{items}</ol> : <ul key={i}>{items}</ul>; }
      case "table": return <div key={i} class="table"><table><thead><tr>{b.head.map((c, n) => <th key={n}><Words c={c} root={root} /></th>)}</tr></thead><tbody>{b.rows.map((r, n) => <tr key={n}>{r.map((c, k) => <td key={k}><Words c={c} root={root} /></td>)}</tr>)}</tbody></table></div>;
    }
  })}</>;
}
function Markdown({ text, root }: { text: string; root?: string }) { const all = useMemo(() => parseMarkdown(text), [text]); return <div class="md"><Blocks all={all} root={root} /></div>; }

// ---------- a conversation ----------
/** What a step did, in a few words. */
function gist(input: string): string {
  try { const j = JSON.parse(input); const v = j.description ?? j.file_path ?? j.path ?? j.command ?? j.pattern ?? j.query ?? j.url; if (typeof v === "string") return v.split("\n")[0]!; } catch { /* plain */ }
  return input.split("\n")[0]!;
}
function Ask({ b, thread, web }: { b: Extract<Part, { k: "ask" }>; thread: string; web: () => void }) {
  const [text, setText] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), live = b.state === "waiting" || b.state === "open";
  const send = async (answer: string) => { setBusy(true); setError(""); try { await call("chat.answer", { thread, ask: b.id, answer }); } catch (e) { setError((e as Error).message); setBusy(false); } };
  return <div class={"ask" + (live ? " live" : "")}>
    <Markdown text={b.title ? `**${b.title}**\n\n${b.question}` : b.question} />
    {!live ? <p class="dim">{b.state === "answered" ? (b.kind ? "Answered" : `You: ${b.answer}`) : b.state === "expired" ? "Not answered in time" : "No longer needed"}</p>
      : b.kind ? <button onClick={web}>Answer in the browser</button> // forms, plans, reviews and secrets
      : <>
        <div class="choices">{b.options.map((o) => <button key={o} disabled={busy} onClick={() => void send(o)}>{o}</button>)}</div>
        {b.allowText && <form class="line" onSubmit={(e) => { e.preventDefault(); if (text.trim()) void send(text.trim()); }}>
          <input aria-label="Your answer" value={text} disabled={busy} placeholder="Your answer" onInput={(e) => setText(e.currentTarget.value)} /><button disabled={busy || !text.trim()}>Send</button>
        </form>}
      </>}
    {error && <p class="bad">{error}</p>}
  </div>;
}
function PartView({ b, root, thread, web }: { b: Part; root?: string; thread: string; web: () => void }) {
  switch (b.k) {
    case "text": return <Markdown text={b.text} root={root} />;
    case "tool": return <details class="step"><summary><span class={"dot " + b.status} role="img" aria-label={b.status === "ok" ? "Done" : b.status === "error" ? "Failed" : "Running"} /><b>{b.name}</b> <span class="dim">{gist(b.input)}</span></summary><pre>{b.input.slice(0, 4000)}</pre>{b.output && <pre>{b.output.slice(0, 4000)}</pre>}</details>;
    case "error": return <p class="bad">{b.text}</p>;
    case "ask": return <Ask b={b} thread={thread} web={web} />;
    case "notice": return <p class="note"><b>{b.title}</b>{b.body && <> {b.body}</>}</p>;
    case "progress": return b.done ? null : <p class="dim">{b.label}{b.max ? ` (${b.value ?? 0} of ${b.max})` : ""}</p>;
    case "process": return <p class="dim">{b.state === "running" ? "Running" : "Ended"}: {b.name}</p>;
    case "wait": return b.state === "waiting" ? <p class="dim">Waiting for {b.what}</p> : null;
    case "checkpoint": return <p class="dim">Saved a point to go back to: {b.name}</p>;
    case "helper": return <p class="dim">Helper, {b.state}: {b.task.split("\n")[0]}</p>;
    case "media": case "widget": case "poll": return <p><button class="link" onClick={web}>{b.k === "media" ? b.name : b.k === "poll" ? `Poll: ${b.question}` : b.title}: open in the browser</button></p>;
    default: return null;
  }
}
/** What was done without a word in between goes together. */
function steps(all: Part[]): Part[][] { const out: Part[][] = []; for (const b of all) { const last = out.at(-1); if (b.k === "tool" && last?.[0]!.k === "tool") last.push(b); else out.push([b]); } return out; }
function Steps({ all, running, children }: { all: Part[]; running: boolean; children: ComponentChildren }) {
  const tools = all as Extract<Part, { k: "tool" }>[], bad = tools.filter((b) => b.status === "error").length, last = tools.at(-1)!, live = running && last.status !== "ok" && last.status !== "error";
  return <details class="steps"><summary><Icon n="down" c="shut" /><span class="title">{live ? <>{last.name} <span class="dim">{gist(last.input)}</span></> : `${tools.length} steps`}</span><span class="dim">{bad ? `${bad} failed` : live ? tools.length : ""}</span></summary>{children}</details>;
}
function Message({ x, t, name, root, web, open }: { x: Turn; t: ThreadSummary; name: string; root?: string; web: () => void; open: (id: string) => void }) {
  const empty = !x.blocks.length, side = t.threads?.filter((b) => b.turn === x.id) ?? [];
  if (x.quiet && !x.prompt) return null;
  if (x.presence) return <p class="dim mid">{x.presence.people.map((p) => p.name).join(", ")} {x.presence.joined ? "joined" : "left"}</p>;
  return <article>
    {x.prompt && !["round", "persona"].includes(x.via ?? "") && <div class="you">{x.by ? <b>{x.by}</b> : null}<Markdown text={x.prompt} root={root} />{x.attachments.length > 0 && <span class="dim">{x.attachments.map((a) => a.name).join(", ")}</span>}</div>}
    {(!empty || x.state === "running" && !x.message) && <div class="them">
      <div class="who"><b>{x.persona?.name ?? name}</b>{x.state === "running" ? <span class="dim"> {t.waiting ? "needs your answer" : "working…"}</span> : x.state === "stopped" ? <span class="dim"> stopped</span> : x.endedAt ? <span class="dim"> {ago(x.endedAt)}</span> : null}</div>
      {steps(x.blocks).map((g, i) => g.length > 2 ? <Steps key={i} all={g} running={x.state === "running"}>{g.map((b, k) => <PartView key={k} b={b} root={root} thread={t.id} web={web} />)}</Steps> : g.map((b, k) => <PartView key={"id" in b && b.id ? b.id : `${i}.${k}`} b={b} root={root} thread={t.id} web={web} />))}
    </div>}
    {side.map((s) => <button key={s.id} class="link" onClick={() => open(s.id)}>Thread: {s.title} ({s.turns})</button>)}
  </article>;
}

function Composer({ text, setText, onSend, busy, running, onStop, hint, children }: { text: string; setText: (s: string) => void; onSend: () => void; busy: boolean; running?: boolean; onStop?: () => void; hint: string; children?: ComponentChildren }) {
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { const b = box.current; if (b) { b.style.height = "0"; b.style.height = Math.min(b.scrollHeight + 2, 260) + "px"; } }, [text]);
  useEffect(() => { const f = () => { const b = box.current; b?.focus(); b?.setSelectionRange(b.value.length, b.value.length); }; f(); addEventListener("doroko-insert", f); return () => removeEventListener("doroko-insert", f); }, []);
  const long = text.length > 8000;
  return <form class="composer" onSubmit={(e) => { e.preventDefault(); onSend(); }}>
    {long && <p class="bad">Too long by {text.length - 8000} characters</p>}
    <div class="box"><textarea ref={box} aria-label="Message" placeholder={hint} value={text} onInput={(e) => setText(e.currentTarget.value)}
      onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (text.trim() && !busy && !long) onSend(); } }} />
    <div class="line">{children}<span class="grow" />{running && <button type="button" class="ico" aria-label="Stop" title="Stop" onClick={onStop}><Icon n="stop" /></button>}<button class="ico go" aria-label={running ? "Send when this reply ends" : "Send"} title={running ? "Send when this reply ends" : "Send"} disabled={busy || !text.trim() || long}><Icon n="send" /></button></div></div>
  </form>;
}

function Chat({ id, spaces, agents, dev, text, setText, go }: { id: string; spaces: Ws[]; agents: Agent[]; dev: string; text: string; setText: (s: string) => void; go: (w: Where) => void }) {
  const [t, setT] = useState<ThreadSummary | null>(null), [turns, setTurns] = useState<Turn[]>([]), [error, setError] = useState(""), [busy, setBusy] = useState(false), [kick, setKick] = useState(0);
  const at = useRef({ rev: 0, boot: "" }), end = useRef<HTMLDivElement>(null), page = useRef<HTMLDivElement>(null), low = useRef(true);
  useEffect(() => { at.current = { rev: 0, boot: "" }; low.current = true; setT(null); setTurns([]); setError(""); }, [id]);
  useTick(async () => {
    try {
      let p = await call<ThreadPoll>("chat.thread", { thread: id, rev: at.current.rev });
      const fresh = at.current.boot !== (p.boot ?? "") && at.current.rev > 0; // Doroko started again: its numbers did too
      if (fresh) p = await call<ThreadPoll>("chat.thread", { thread: id, rev: 0 });
      at.current = { rev: p.rev, boot: p.boot ?? "" };
      setT(p.thread); setError("");
      if (p.turns.length || fresh) setTurns((old) => { const m = new Map(fresh ? [] : old.map((x) => [x.id, x])); for (const x of p.turns) m.set(x.id, x); return [...m.values()]; });
      const last = p.turns.at(-1);
      if (last && !p.thread.running) void call("chat.seen", { at: { [id]: Date.now() } }).catch(() => {});
      return p.thread.running || p.thread.reading?.length ? 600 : 2500;
    } catch (e) { setError((e as Error).message); return 3000; }
  }, [id, kick]);
  useLayoutEffect(() => { if (low.current) end.current?.scrollIntoView({ block: "end" }); }, [turns]);
  const channel = !!t && isChannel(t), ws = spaces.find((w) => w.id === t?.ws), name = agents.find((a) => a.id === t?.agent)?.name ?? "Agent";
  const web = () => host.postMessage({ t: "web", hash: `#/c/${dev}/${t?.ws}/${id}` });
  const send = async () => {
    if (!t) return;
    setBusy(true); setError("");
    try {
      await call("chat.send", channel ? { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: id, prompt: text, participate: true }
        : { ws: t.ws, agent: t.agent, thread: id, prompt: text, ...(t.model ? { model: t.model } : {}), ...(t.effort ? { effort: t.effort } : {}), ...(t.running ? { queue: true } : {}) });
      setText(""); low.current = true; setKick((n) => n + 1);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return <>
    <header><button class="ico" aria-label="All chats" title="All chats" onClick={() => go({ at: "list" })}><Icon n="back" /></button><b class="title" title={t?.title}>{t?.title ?? "Loading…"}</b><button class="ico" aria-label="Open in the browser" title="Open in the browser" onClick={web}><Icon n="out" /></button></header>
    <main ref={page} onScroll={() => { const p = page.current!; low.current = p.scrollHeight - p.scrollTop - p.clientHeight < 60; }}>
      {t?.branch && <button class="link" onClick={() => go({ at: "chat", id: t.branch!.parent })}>In the chat “{t.branch.title}”</button>}
      {t && turns.map((x) => <Message key={x.id} x={x} t={t} name={name} root={ws?.path} web={web} open={(to) => go({ at: "chat", id: to })} />)}
      {t?.queued?.map((q) => <div key={q.id} class="you queued"><span class="dim">Sent when this reply ends</span><p>{q.prompt}</p><button class="link" onClick={() => void call("chat.queue.remove", { thread: id, id: q.id }).then(() => setKick((n) => n + 1), () => {})}>Remove</button></div>)}
      {error && <p class="bad" role="alert">{error}</p>}
      <div ref={end} />
    </main>
    {t?.handedOver ? <p class="pad dim">This chat went on with another agent. <button class="link" onClick={web}>Open in the browser</button></p>
      : <Composer text={text} setText={setText} onSend={() => void send()} busy={busy || !t} running={!!t?.running && !channel} onStop={() => void call("chat.stop", { thread: id }).catch((e) => setError(e.message))} hint={channel ? `Message #${t!.title}` : `Message ${name}`} />}
  </>;
}

function NewChat({ here, agents, text, setText, go, folder }: { here?: Ws; agents: Agent[]; text: string; setText: (s: string) => void; go: (w: Where) => void; folder?: string }) {
  const can = agents.filter((a) => a.installed && a.sessions), [pick, setPick] = useState<string>(host.getState()?.agent ?? ""), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const agent = can.find((a) => a.id === pick) ?? can[0];
  const send = async () => {
    if (!here || !agent) return;
    setBusy(true); setError("");
    try { const t = await call<ThreadSummary>("chat.send", { ws: here.id, agent: agent.id, prompt: text }); setText(""); go({ at: "chat", id: t.id }); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return <>
    <header><button class="ico" aria-label="All chats" title="All chats" onClick={() => go({ at: "list" })}><Icon n="back" /></button><b class="title">New chat</b></header>
    <main class="pad">
      {!folder ? <p>Open a folder to start a chat about it.</p> : !here ? <><p><b>{folder}</b> is not in Doroko yet.</p><button onClick={() => host.postMessage({ t: "add" })}>Add this folder</button></>
        : !can.length ? <p>No agent that can chat is installed on this computer.</p> : !agent!.enabled ? <p>Agents are off on this computer. Turn them on in a terminal: <code>doroko agents on</code></p>
        : <p class="dim">The agent works in <b>{here.name}</b>, with full access to it.</p>}
      {error && <p class="bad" role="alert">{error}</p>}
    </main>
    {here && agent?.enabled && <Composer text={text} setText={setText} onSend={() => void send()} busy={busy} hint="What should it do?">
      <select aria-label="Agent" value={agent.id} onChange={(e) => { setPick(e.currentTarget.value); host.setState({ ...host.getState(), agent: e.currentTarget.value }); }}>{can.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
    </Composer>}
  </>;
}

/** When something was, as a person sorts it. */
function dayOf(at: number): string {
  const d = new Date(); d.setHours(0, 0, 0, 0); const days = Math.ceil((d.getTime() - at) / 86_400_000);
  return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days < 7 ? "This week" : days < 30 ? "This month" : "Older";
}
function List({ here, spaces, go }: { here?: Ws; spaces: Ws[]; go: (w: Where) => void }) {
  const [all, setAll] = useState<ThreadSummary[] | null>(null), [error, setError] = useState(""), [q, setQ] = useState(""), [wide, setWide] = useState<boolean>(!here || !!host.getState()?.wide), [more, setMore] = useState(60);
  useTick(async () => { try { setAll(await call<ThreadSummary[]>("chat.threads")); setError(""); } catch (e) { setError((e as Error).message); } return 3000; }, []);
  const when = (t: ThreadSummary) => t.at ?? t.updatedAt, find = q.trim().toLowerCase(), own = (all ?? []).filter((t) => !t.branch && (find ? `${t.title} ${t.preview ?? ""}`.toLowerCase().includes(find) : !t.resolved)).sort((a, b) => when(b) - when(a));
  const near = own.filter((t) => isChannel(t) || wide || !here || t.ws === here.id), needs = near.filter((t) => t.waiting), busy = near.filter((t) => t.running && !t.waiting && !isChannel(t)), rooms = near.filter((t) => isChannel(t) && !t.waiting), old = near.filter((t) => !isChannel(t) && !t.waiting && !t.running);
  const days = new Map<string, ThreadSummary[]>(); for (const t of old.slice(0, more)) { const d = dayOf(when(t)); days.set(d, [...days.get(d) ?? [], t]); }
  const row = (t: ThreadSummary, state: "needs" | "busy" | "room" | "old") => <button key={t.id} class={"row " + state} onClick={() => go({ at: "chat", id: t.id })}>
    {state === "room" ? <Icon n="hash" /> : <span class={"dot " + (state === "needs" ? "warn" : state === "busy" ? "running" : t.last === "error" ? "error" : "none")} />}
    <span class="text"><span class="line"><span class="title">{t.title}</span><span class="dim">{state === "busy" ? "working" : ago(when(t))}</span></span>
      <span class="dim title">{state === "needs" ? "Needs your answer" : t.preview || (wide ? "" : "No answer yet")}{wide && !isChannel(t) ? `${t.preview ? " · " : ""}${spaces.find((w) => w.id === t.ws)?.name ?? ""}` : ""}</span></span>
  </button>;
  return <>
    <div class="tools"><label class="find"><Icon n="search" /><input type="search" aria-label="Search chats" placeholder="Search chats" value={q} onInput={(e) => setQ(e.currentTarget.value)} /></label>
      {here && <button class="link" aria-pressed={wide} onClick={() => { setWide(!wide); host.setState({ ...host.getState(), wide: !wide }); }}>{wide ? `Only ${here.name}` : "All folders"}</button>}</div>
    <main>
      {error && <p class="bad pad" role="alert">{error}</p>}
      {!all && !error && <p class="dim pad">Loading…</p>}
      {needs.length > 0 && <Fold id="needs" title="Needs you" note={needs.length}>{needs.map((t) => row(t, "needs"))}</Fold>}
      {busy.length > 0 && <Fold id="busy" title="Working" note={busy.length}>{busy.map((t) => row(t, "busy"))}</Fold>}
      {[...days].map(([d, list]) => <Fold key={d} id={"day " + d} title={d}>{list.map((t) => row(t, "old"))}</Fold>)}
      {old.length > more && <button class="link pad" onClick={() => setMore(more + 100)}>Show older chats</button>}
      {rooms.length > 0 && <Fold id="rooms" title="Channels" note={rooms.length}>{rooms.map((t) => row(t, "room"))}</Fold>}
      {all && !near.length && <div class="pad center"><p class="dim">{find ? "Nothing found." : here && !wide ? `No chats about ${here.name} yet.` : "No chats yet."}</p>{!find && <button onClick={() => go({ at: "new" })}>New chat</button>}</div>}
    </main>
  </>;
}

// ---------- suggestions and commit messages ----------
const SET = (key: Setting, value: unknown) => host.postMessage({ t: "set", key, value });
const catalogs = new Map<string, Promise<AgentModelCatalog>>();
const catalog = (agent: string) => { const had = catalogs.get(agent); if (had) return had; const p = call<AgentModelCatalog>("assist.models", { agent }); catalogs.set(agent, p); p.then((c) => { if (!c.models.length) catalogs.delete(agent); }, () => catalogs.delete(agent)); return p; };
/** Who writes: the agent, its model, and how much it thinks. */
function Who({ v, of }: { v: AssistView; of: "suggestions" | "commit" }) {
  const own = v.settings[`${of}.agent`] as string, agent = own || (of === "suggestions" ? v.agents[0]?.id ?? "" : ""), a = v.agents.find((x) => x.id === agent), [c, setC] = useState<AgentModelCatalog | null>(null), [error, setError] = useState("");
  useEffect(() => { let on = true; setC(null); setError(""); if (agent) catalog(agent).then((x) => { if (on) { setC(x); if (!x.models.length) setError(x.note ?? "It did not say which models it has."); } }, (e) => { if (on) setError(e.message); }); return () => { on = false; }; }, [agent]);
  const model = v.settings[`${of}.model`] as string, effort = v.settings[`${of}.effort`] as string, shown = model || a?.quick || "", m = c?.models.find((x) => x.id === shown);
  const pick = (id: string) => { SET(`${of}.agent`, id); SET(`${of}.model`, ""); SET(`${of}.effort`, ""); };
  return <>
    <label class="field"><span>Agent</span><select value={own} onChange={(e) => pick(e.currentTarget.value)}><option value="">{of === "commit" ? "Same as for code" : `Quickest (${v.agents[0]?.name ?? "none installed"})`}</option>{v.agents.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
    {agent && <label class="field"><span>Model</span><select value={model} disabled={!c} onChange={(e) => { SET(`${of}.model`, e.currentTarget.value); SET(`${of}.effort`, ""); }}><option value="">{c || error ? a?.quick ? `Quick (${a.quick})` : "Its default" : "Loading…"}</option>{model && !m && <option value={model}>{model}</option>}{c?.models.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>}
    {m && m.efforts.length > 0 && a?.ready && <label class="field"><span>Thinking</span><select value={effort} onChange={(e) => SET(`${of}.effort`, e.currentTarget.value)}><option value="">As little as possible</option>{m.efforts.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>}
    {error && <p class="dim">{error}</p>}
    {a && !a.ready && <p class="dim">{a.name} starts anew for each answer, so it takes longer.</p>}
    {a?.plan !== undefined && <p class="dim">{a.plan}% of its plan is used.</p>}
  </>;
}
const num = (x: number) => x >= 1000 ? `${(x / 1000).toFixed(1)}k` : String(x);
const STATE: Record<Entry["state"], [string, keyof typeof ICONS]> = { asking: ["Asking…", "dash"], offered: ["Not used", "dash"], used: ["Used", "check"], nothing: ["No suggestion", "dash"], stopped: ["Stopped", "x"], failed: ["Failed", "warn"] };
/** A change as lines that go and come. */
const Diff = ({ old, now }: { old: string; now: string }) => { const a = old.split("\n"), b = now.split("\n"); return <pre class="diff">{a.filter((l) => !b.includes(l)).map((l, i) => <span key={"a" + i} class="gone">{l || " "}</span>)}{b.filter((l) => !a.includes(l)).map((l, i) => <span key={"b" + i} class="come">{l || " "}</span>)}</pre>; };
function Sent({ e, d }: { e: Entry; d?: Detail }) {
  const [open, setOpen] = useState(false), n = e.changes?.length ?? 0, [known, icon] = STATE[e.state], label = e.state === "nothing" && n ? "Did not fit any more" : known;
  const first = (e.text || e.changes?.[0]?.new || "").split("\n").find((l) => l.trim())?.trim();
  return <div class={"sent " + e.state}>
    <button class="row" aria-expanded={open} title={label} onClick={() => { setOpen(!open); if (!open) host.postMessage({ t: "detail", n: e.n }); }}>
      <Icon n={e.kind === "commit" && e.state === "used" ? "pen" : icon} />
      <span class="text">{first ? <code class="title">{first}</code> : <span class="title dim">{e.error ?? label}</span>}
        <span class="dim title">{e.kind === "commit" ? "Commit message" : e.where.split("/").at(-1)}{n ? ` · ${n} ${n === 1 ? "change" : "changes"} elsewhere` : ""}{e.ms !== undefined ? ` · ${(e.ms / 1000).toFixed(1)} s` : ""}</span></span>
      <Icon n="down" c={open ? "" : "shut"} /></button>
    {open && <div class="inside">
      <p class="dim">{label} · {e.agent}{e.model ? `, ${e.model}` : ""}{e.kind === "code" ? e.by === "you" ? " · on the shortcut" : " · while typing" : ""} · {new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</p>
      {e.error && <p class="bad">{e.error}</p>}
      {e.text && <pre class="diff"><span class="come">{e.text}</span></pre>}
      {e.changes?.map((c, i) => <Diff key={i} old={c.old} now={c.new} />)}
      {e.kind === "code" && <button class="link" onClick={() => host.postMessage({ t: "goto", n: e.n })}>Go to {e.where}</button>}
      {e.pieces && <><h3>What it saw</h3><ul class="pieces">{e.pieces.map((p, i) => <li key={i}><span class="title">{p.what}{p.path ? <>: <code>{p.path}</code></> : ""}</span><span class="dim">{num(p.chars)}</span></li>)}</ul></>}
      {!!e.left?.length && <><h3>Left out</h3><ul class="pieces">{e.left.slice(0, 20).map((l) => <li key={l}>{l}</li>)}{e.left.length > 20 && <li>and {e.left.length - 20} more</li>}</ul></>}
      {e.usage && <p class="dim">{num(e.usage.input + e.usage.cached)} tokens read{e.usage.cached ? ` (${num(e.usage.cached)} from the cache)` : ""}, {num(e.usage.output)} written{e.usage.cost ? ` · about $${e.usage.cost.toFixed(4)}` : ""}</p>}
      {d && <><details class="step more"><summary>The exact text that was sent</summary><pre>{d.system}{"\n\n"}{d.prompt.slice(0, 20_000)}{d.prompt.length > 20_000 ? "\n[…]" : ""}</pre></details><details class="step more"><summary>The exact answer</summary><pre>{d.raw || "(empty)"}</pre></details>
        <button class="link" onClick={() => host.postMessage({ t: "detail", n: e.n, open: true })}>Open all of it in the editor</button></>}
    </div>}
  </div>;
}
function Assist({ v, details, go }: { v: AssistView | null; details: Map<number, Detail>; go: (w: Where) => void }) {
  const head = <header><button class="ico" aria-label="All chats" title="All chats" onClick={() => go({ at: "list" })}><Icon n="back" /></button><b class="title">Suggestions</b></header>;
  if (!v) return <>{head}<p class="dim pad">Loading…</p></>;
  const s = v.settings, mode = s["suggestions.mode"] as string, off = s["suggestions.languagesOff"] as string[], auto = mode === "automatic";
  const number = (k: Setting, label: string, min: number, max: number, unit: string) => <label class="field"><span>{label}</span><span class="line"><input type="number" min={min} max={max} value={s[k]} onChange={(e) => { const x = Number(e.currentTarget.value); if (Number.isFinite(x)) SET(k, Math.min(max, Math.max(min, Math.round(x)))); }} /><span class="dim">{unit}</span></span></label>;
  const check = (on: boolean, label: string, set?: (on: boolean) => void) => <label class="check"><span class="title">{label}</span><input type="checkbox" role="switch" checked={on} disabled={!set} onChange={(e) => set?.(e.currentTarget.checked)} /></label>, sees = (k: Setting, label: string) => check(s[k], label, (on) => SET(k, on));
  const modes = [["automatic", "While I type", "after a pause"], ["shortcut", "On the shortcut", "Ctrl+Alt+Space"], ["off", "Off", ""]] as const, used = v.entries.filter((e) => e.state === "used").length;
  return <>{head}
    <main>
      <Fold id="s when" title="When" note={auto && v.paused ? "paused" : undefined}>
        <div role="radiogroup" aria-label="When it suggests">{modes.map(([id, label, note]) => <label key={id} class="choice"><input type="radio" name="mode" checked={mode === id} onChange={() => SET("suggestions.mode", id)} /><span class="title">{label}</span><span class="dim">{note}</span></label>)}</div>
        {auto && v.paused && <p class="note">Paused: {v.paused}.</p>}
        {auto && v.lang && check(!off.includes(v.lang), `In ${v.lang} files`, () => SET("suggestions.languagesOff", off.includes(v.lang!) ? off.filter((x) => x !== v.lang) : [...off, v.lang]))}
      </Fold>
      <Fold id="s who" title="Who"><Who v={v} of="suggestions" /></Fold>
      <Fold id="s what" title="What it suggests">
        {number("suggestions.maxLines", "At most", 1, 300, "lines")}
        {sees("suggestions.edits", "Changes in other lines too")}
      </Fold>
      <Fold id="s sees" title="What it sees">
        {sees("suggestions.contextFiles", "Parts of other open files")}{sees("suggestions.contextEdits", "What I changed last")}{sees("suggestions.contextProblems", "Errors near the cursor")}{sees("suggestions.contextChat", "The chat open here")}
        <p class="dim side">And the code around the cursor. Files with secrets and files Git ignores are never sent.</p>
      </Fold>
      {auto && <Fold id="s limits" title="Limits" note={`${v.today} today`}>{number("suggestions.delay", "Wait", 150, 5000, "ms pause")}{number("suggestions.dailyLimit", "At most", 0, 100_000, "a day, 0: any")}{number("suggestions.pauseAt", "Pause at", 1, 100, "% of the plan")}</Fold>}
      <Fold id="s commit" title="Commit messages">
        <Who v={v} of="commit" />{number("commit.history", "It sees", 0, 30, "earlier ones")}
        <label class="rules"><span>My rules</span><textarea rows={3} placeholder="For example: one line, in English, with the ticket number" maxLength={2000} value={s["commit.rules"]} onChange={(e) => SET("commit.rules", e.currentTarget.value)} /></label>
      </Fold>
      <Fold id="s scenes" title="Behind the scenes" note={v.entries.length ? `${used} of ${v.entries.length} used` : undefined}>
        {v.entries.length ? <>{v.entries.map((e) => <Sent key={e.n} e={e} d={details.get(e.n)} />)}<button class="link side" onClick={() => host.postMessage({ t: "clear" })}>Clear the list</button></> : <p class="dim side">Nothing was asked yet. What is sent, what comes back and what it costs will be here. The list is not saved.</p>}
      </Fold>
    </main></>;
}

// ---------- all of it ----------
function App() {
  const [s, setS] = useState<Extract<ToPage, { t: "status" }> | null>(null), [where, set] = useState<Where>(host.getState()?.where ?? { at: "list" }), [text, setText] = useState<string>(host.getState()?.text ?? "");
  const [spaces, setSpaces] = useState<Ws[]>([]), [agents, setAgents] = useState<Agent[]>([]), now = useRef(where); now.current = where;
  const [assist, setAssist] = useState<AssistView | null>(null), [details, setDetails] = useState<Map<number, Detail>>(new Map());
  const go = (w: Where) => { set(w); host.setState({ ...host.getState(), where: w }); };
  useEffect(() => { host.setState({ ...host.getState(), text }); }, [text]);
  useEffect(() => {
    const f = (e: MessageEvent<ToPage>) => {
      const m = e.data;
      if (!m || typeof m !== "object") return;
      if (m.t === "status") { setS(m); if (m.status.s !== "ready") { for (const a of asked.values()) a.fail(new Error("Doroko is not connected")); asked.clear(); } }
      else if (m.t === "answer") { const a = asked.get(m.id); asked.delete(m.id); if (m.ok) a?.done(m.r); else a?.fail(new Error(m.e)); }
      else if (m.t === "insert") { if (now.current.at === "list") go({ at: "new" }); setText((x) => (x.trim() ? x.replace(/\s*$/, "\n\n") : "") + m.text); setTimeout(() => dispatchEvent(new Event("doroko-insert")), 50); }
      else if (m.t === "open") go({ at: "chat", id: m.thread });
      else if (m.t === "assisted") setAssist(m.view);
      else if (m.t === "detail") setDetails((old) => new Map(old).set(m.d.n, m.d));
      else if (m.t === "new" || m.t === "list" || m.t === "assist") go({ at: m.t }); // and nothing else: the editor sends this page messages of its own
    };
    addEventListener("message", f); host.postMessage({ t: "hi" });
    return () => removeEventListener("message", f);
  }, []);
  const ready = s?.status.s === "ready";
  useEffect(() => { host.postMessage({ t: "at", ...(where.at === "chat" ? { thread: where.id } : {}), ...(where.at === "assist" ? { assist: true } : {}) }); }, [where, ready]);
  useEffect(() => { if (ready) { void call<Ws[]>("ws.list").then(setSpaces, () => {}); void call<Agent[]>("agents.detect").then(setAgents, () => {}); } }, [ready, s, where.at === "new"]);
  const off = ready && where.at === "new" && agents.some((a) => a.installed && !a.enabled); // until they are turned on in a terminal
  useEffect(() => { if (!off) return; const timer = setInterval(() => void call<Agent[]>("agents.detect").then(setAgents, () => {}), 3000); return () => clearInterval(timer); }, [off]);
  const norm = (p: string) => p.replaceAll("\\", "/").replace(/\/$/, "").toLowerCase(), here = s?.folder && spaces.find((w) => norm(w.path) === norm(s.folder!.path));
  if (!s) return <p class="dim pad">Loading…</p>;
  const st = s.status;
  if (st.s === "wait") return <div class="pad center"><h2>Approve this editor</h2><p>Check that Doroko shows the same code, then approve it there.</p><p class="code">{st.code}</p><p class="dim">In the terminal where you ran <code>doroko vscode</code>, or on this device's page in Doroko.</p></div>;
  if (st.s === "changed") return <div class="pad center"><h2>This is another Doroko</h2><p>Its key is not the one you approved this editor with. That is normal after Doroko was installed anew. If you did not do that, do not connect.</p><button onClick={() => host.postMessage({ t: "forget" })}>I reinstalled it: connect anew</button></div>;
  if (st.s !== "ready") return <div class="pad center"><h2>Connect to Doroko</h2>{st.s === "off" && st.why ? <p class="bad">{st.why}</p> : <p>Doroko has to run on this computer and let editors connect. This command sets it up:</p>}<p class="code small">doroko vscode</p>
    <button onClick={() => { host.postMessage({ t: "setup" }); host.postMessage({ t: "connect" }); }}>Run it in a terminal</button><button class="second" onClick={() => host.postMessage({ t: "connect" })}>Connect</button>{st.s === "connecting" && <p class="dim">Connecting…</p>}</div>;
  return <div class="app">
    {s.update && <p class="banner">Doroko was updated. <button class="link" onClick={() => host.postMessage({ t: "reload" })}>Reload the window</button> to use the new extension.</p>}
    {where.at === "assist" ? <Assist v={assist} details={details} go={go} /> : where.at === "chat" ? <Chat key={where.id} id={where.id} spaces={spaces} agents={agents} dev={st.dev} text={text} setText={setText} go={go} />
      : where.at === "new" ? <NewChat here={here} agents={agents} text={text} setText={setText} go={go} folder={s.folder?.name} /> : <List key={here?.id} here={here} spaces={spaces} go={go} />}
  </div>;
}
render(<App />, document.getElementById("app")!);
