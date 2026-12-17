import { useState } from "preact/hooks";
import type { CustomToolView, Schedule, ToolKind, ToolParam } from "../shared/bridge.ts";
import { ago, api, rpc, toast, useLoad } from "./api.ts";
import { everyText } from "./chat/bridgeblocks.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { usePageTitle } from "./prefs.ts";
import { href } from "./router.ts";
import { Badge, Button, Card, Empty, ErrorBox, Field, Header, IconButton, Notice, Segmented, Select, Sheet, Spinner } from "./ui.tsx";

type Ws = { id: string; name: string };
type AgentInfo = { id: string; name: string; installed: boolean; sessions?: boolean };
type Device = { id: string; name: string; online: boolean; protocol: number };

const KIND: Record<ToolKind, { label: string; icon: IconName; hint: string }> = {
  script: { label: "Script", icon: "terminal", hint: "Runs a program on the device (no shell). Inputs go in {{name}} placeholders and as JSON on stdin." },
  http: { label: "Web request", icon: "external", hint: "Calls a URL with the inputs. Saved headers (like an API key) are added by Doroko, so the key never appears in the conversation." },
  skill: { label: "Skill", icon: "file", hint: "Markdown instructions an agent reads when the task matches the description." },
};
const isMissing = (m: string) => /invalid request|unknown method/i.test(m);

/** Tools, skills and schedules for the agents on one device (#/d/<id>/tools). */
export function ToolsPage({ devId, tab }: { devId: string; tab: string }) {
  const dev = useLoad(async () => { const r = await api<Device[]>("/api/devices"); return r.ok ? r.data.find((d) => d.id === devId) ?? null : null; }, [devId]);
  const ws = useLoad(() => rpc<Ws[]>(devId, "ws.list"), [devId]);
  usePageTitle(dev.data?.name, "Agent tools");
  const current = tab === "schedules" ? "schedules" : tab === "connect" ? "connect" : "tools";
  const go = (t: string) => { location.hash = href(["d", devId, "tools"], { tab: t }); };
  const wsName = (id?: string) => (id ? ws.data?.find((w) => w.id === id)?.name ?? "removed workspace" : "All workspaces");
  return (
    <>
      <Header title="Agent tools" sub={dev.data?.name} showBack />
      <div class="page wide stack">
        {dev.data && !dev.data.online && <Notice tone="warn">The device is offline; tools and schedules load when it is back.</Notice>}
        {dev.data && dev.data.protocol < 17 && <Notice tone="warn">Update this device's daemon to use agent tools, questions, notifications and schedules.</Notice>}
        <Segmented value={current} options={[["tools", "Tools & skills"], ["schedules", "Schedules"], ["connect", "How it works"]]} onChange={go} label="Section" />
        {current === "tools" && <ToolsList devId={devId} ws={ws.data ?? []} wsName={wsName} />}
        {current === "schedules" && <SchedulesList devId={devId} ws={ws.data ?? []} wsName={wsName} />}
        {current === "connect" && <HowItWorks devId={devId} />}
      </div>
    </>
  );
}

// ---------------- tools & skills ----------------
type Draft = { id?: string; kind: ToolKind; name: string; description: string; ws: string; enabled: boolean; params: ToolParam[]; command: string; timeoutSec: string; url: string; method: "GET" | "POST"; headers: { name: string; value: string; saved: boolean }[]; content: string };
const blank = (kind: ToolKind): Draft => ({ kind, name: "", description: "", ws: "", enabled: true, params: [], command: "", timeoutSec: "", url: "", method: "POST", headers: [], content: "" });
const fromTool = (t: CustomToolView): Draft => ({
  id: t.id, kind: t.kind, name: t.name, description: t.description, ws: t.ws ?? "", enabled: t.enabled, params: t.params, command: (t.command ?? []).join("\n"),
  timeoutSec: t.timeoutSec ? String(t.timeoutSec) : "", url: t.url ?? "", method: t.method ?? "POST", headers: (t.headerNames ?? []).map((n) => ({ name: n, value: "", saved: true })), content: t.content ?? "",
});

function ToolsList({ devId, ws, wsName }: { devId: string; ws: Ws[]; wsName: (id?: string) => string }) {
  const list = useLoad(() => rpc<CustomToolView[]>(devId, "tools.list"), [devId]);
  const [edit, setEdit] = useState<Draft | null>(null);
  const [test, setTest] = useState<CustomToolView | null>(null);
  const remove = async (t: CustomToolView) => {
    if (!confirm(`Delete ${t.kind === "skill" ? "skill" : "tool"} “${t.name}”?`)) return;
    try { await rpc(devId, "tools.delete", { id: t.id }); list.reload(); } catch (e) { toast((e as Error).message, true); }
  };
  if (list.error) return isMissing(list.error) ? <Notice tone="warn">This device's daemon is too old for agent tools. Update it first.</Notice> : <ErrorBox msg={list.error} retry={list.reload} />;
  if (!list.data) return <Spinner />;
  return (
    <>
      <div class="row"><p class="faint small grow">Agents started from Doroko can call these (and read skills) through the Doroko bridge, in every mode.</p>
        <Button sm primary icon="plus" onClick={() => setEdit(blank("script"))}>Add</Button></div>
      {list.data.length === 0 ? <Card><Empty icon="tool" title="No tools or skills yet">
        <p class="small">Give agents a deploy script, a call to your API (with its key kept on the device), or written instructions for recurring tasks.</p>
      </Empty></Card> : <div class="list">{list.data.map((t) => (
        <div class={"item" + (t.enabled ? "" : " item-off")} key={t.id}>
          <div class="item-lead grow"><Icon name={KIND[t.kind].icon} size={16} />
            <div class="item-main"><div class="item-title mono">{t.name}</div><div class="item-sub">{t.description || KIND[t.kind].label}</div>
              <div class="tool-badges"><Badge>{KIND[t.kind].label}</Badge><Badge>{wsName(t.ws)}</Badge>{!t.enabled && <Badge tone="warn">Off</Badge>}{t.params.length > 0 && <Badge>{t.params.length} input{t.params.length === 1 ? "" : "s"}</Badge>}</div></div></div>
          <div class="item-end">
            {t.kind !== "skill" && <IconButton icon="play" label={`Test ${t.name}`} onClick={() => setTest(t)} />}
            <IconButton icon="pencil" label={`Edit ${t.name}`} onClick={() => setEdit(fromTool(t))} />
            <IconButton icon="trash" label={`Delete ${t.name}`} onClick={() => void remove(t)} />
          </div>
        </div>
      ))}</div>}
      {edit && <ToolEditor devId={devId} ws={ws} draft={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); list.reload(); }} />}
      {test && <ToolTest devId={devId} ws={ws} tool={test} onClose={() => setTest(null)} />}
    </>
  );
}

function ToolEditor({ devId, ws, draft, onClose, onSaved }: { devId: string; ws: Ws[]; draft: Draft; onClose: () => void; onSaved: () => void }) {
  const [d, setD] = useState(draft);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<Draft>) => setD({ ...d, ...p });
  const setParam = (i: number, p: Partial<ToolParam>) => set({ params: d.params.map((x, j) => (j === i ? { ...x, ...p } : x)) });
  const setHeader = (i: number, p: Partial<Draft["headers"][number]>) => set({ headers: d.headers.map((x, j) => (j === i ? { ...x, ...p } : x)) });
  const save = async () => {
    setBusy(true);
    const body: Record<string, unknown> = { ...(d.id ? { id: d.id } : {}), kind: d.kind, name: d.name.trim(), description: d.description.trim(), enabled: d.enabled, ...(d.ws ? { ws: d.ws } : {}) };
    if (d.kind !== "skill") body.params = d.params.filter((p) => p.name.trim()).map((p) => ({ ...p, name: p.name.trim() }));
    if (d.timeoutSec.trim()) body.timeoutSec = Number(d.timeoutSec);
    if (d.kind === "script") body.command = d.command.split("\n").map((x) => x.trim()).filter(Boolean);
    if (d.kind === "http") { body.url = d.url.trim(); body.method = d.method; body.headers = d.headers.filter((h) => h.name.trim()).map((h) => ({ name: h.name.trim(), ...(h.value || !h.saved ? { value: h.value } : {}) })); }
    if (d.kind === "skill") body.content = d.content;
    try { await rpc(devId, "tools.save", body); toast(d.id ? "Saved" : "Added"); onSaved(); }
    catch (e) { toast((e as Error).message === "invalid request" ? "Check the fields: names are lowercase letters, digits, - and _; URLs must be https (or http on this machine)" : (e as Error).message, true); }
    setBusy(false);
  };
  const valid = /^[a-z][a-z0-9_-]{0,39}$/.test(d.name.trim()) && !d.name.startsWith("doroko") && (d.kind === "script" ? !!d.command.trim() : d.kind === "http" ? !!d.url.trim() : !!d.content.trim());
  return (
    <Sheet title={d.id ? `Edit ${d.name}` : "Add a tool or skill"} large scrollable onClose={onClose}>
      <div class="stack tool-editor">
        {!d.id && <Segmented value={d.kind} options={[["script", "Script"], ["http", "Web request"], ["skill", "Skill"]]} onChange={(k) => set({ kind: k })} label="Kind" />}
        <p class="faint xs">{KIND[d.kind].hint}</p>
        <div class="grid2">
          <Field label="Name" hint="lowercase, e.g. deploy_staging"><input value={d.name} maxLength={40} placeholder="run_tests" onInput={(e) => set({ name: e.currentTarget.value.toLowerCase() })} /></Field>
          <Field label="Available in"><Select value={d.ws} onChange={(v) => set({ ws: v })} options={[{ value: "", label: "All workspaces" }, ...ws.map((w) => ({ value: w.id, label: w.name }))]} /></Field>
        </div>
        <Field label="Description" hint="Agents decide when to use it from this, so say what it does and when."><input value={d.description} maxLength={300} placeholder="Runs the full test suite and prints failures" onInput={(e) => set({ description: e.currentTarget.value })} /></Field>
        {d.kind === "script" && <>
          <Field label="Command" hint="One argument per line, first line is the program. Runs in the workspace folder. Example: npm / run / test / -- / {{filter}}">
            <textarea class="mono" rows={4} value={d.command} placeholder={"npm\nrun\ntest"} onInput={(e) => set({ command: e.currentTarget.value })} /></Field>
          <Field label="Time limit (seconds)" hint="1 to 600; default 60"><input inputMode="numeric" value={d.timeoutSec} placeholder="60" onInput={(e) => set({ timeoutSec: e.currentTarget.value.replace(/\D/g, "") })} /></Field>
        </>}
        {d.kind === "http" && <>
          <div class="grid2 grid-narrow-first">
            <Field label="Method"><Select value={d.method} onChange={(v) => set({ method: v as "GET" | "POST" })} options={[{ value: "POST", label: "POST (JSON body)" }, { value: "GET", label: "GET (query string)" }]} /></Field>
            <Field label="URL" hint="https, or http on this machine; {{name}} placeholders allowed"><input class="mono" value={d.url} placeholder="https://api.example.com/deploy" onInput={(e) => set({ url: e.currentTarget.value })} /></Field>
          </div>
          <div class="field"><label>Headers</label>
            {d.headers.map((h, i) => <div class="input-row" key={i}>
              <input class="mono" value={h.name} placeholder="Authorization" aria-label="Header name" onInput={(e) => setHeader(i, { name: e.currentTarget.value })} />
              <input class="mono" type="password" autoComplete="off" value={h.value} placeholder={h.saved ? "saved (leave blank to keep)" : "value"} aria-label="Header value" onInput={(e) => setHeader(i, { value: e.currentTarget.value })} />
              <IconButton icon="x" label="Remove header" onClick={() => set({ headers: d.headers.filter((_, j) => j !== i) })} />
            </div>)}
            <div><Button sm icon="plus" disabled={d.headers.length >= 10} onClick={() => set({ headers: [...d.headers, { name: "", value: "", saved: false }] })}>Header</Button></div>
            <div class="hint">Values stay on the device and are never shown again, here or to the agent.</div>
          </div>
        </>}
        {d.kind === "skill" && <Field label="Instructions (markdown)" hint="Up to 20,000 characters.">
          <textarea rows={12} value={d.content} maxLength={20000} placeholder={"# Releasing\n1. Bump the version in package.json\n2. …"} onInput={(e) => set({ content: e.currentTarget.value })} /></Field>}
        {d.kind !== "skill" && <div class="field"><label>Inputs</label>
          {d.params.map((p, i) => <div class="param-row" key={i}>
            <input class="mono" value={p.name} placeholder="name" aria-label="Input name" maxLength={40} onInput={(e) => setParam(i, { name: e.currentTarget.value })} />
            <Select sm value={p.type} onChange={(v) => setParam(i, { type: v as ToolParam["type"] })} options={[{ value: "string", label: "text" }, { value: "number", label: "number" }, { value: "boolean", label: "yes/no" }]} />
            <label class="cbx"><input type="checkbox" checked={p.required} onChange={(e) => setParam(i, { required: e.currentTarget.checked })} />required</label>
            <input class="param-desc" value={p.description} placeholder="what it is" aria-label="Input description" maxLength={200} onInput={(e) => setParam(i, { description: e.currentTarget.value })} />
            <IconButton icon="x" label="Remove input" onClick={() => set({ params: d.params.filter((_, j) => j !== i) })} />
          </div>)}
          <div><Button sm icon="plus" disabled={d.params.length >= 12} onClick={() => set({ params: [...d.params, { name: "", type: "string", description: "", required: false }] })}>Input</Button></div>
        </div>}
        <label class="cbx"><input type="checkbox" checked={d.enabled} onChange={(e) => set({ enabled: e.currentTarget.checked })} />Enabled</label>
        <div class="row"><Button primary disabled={busy || !valid} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</Button><Button onClick={onClose}>Cancel</Button></div>
      </div>
    </Sheet>
  );
}

function ToolTest({ devId, ws, tool, onClose }: { devId: string; ws: Ws[]; tool: CustomToolView; onClose: () => void }) {
  const [wsId, setWs] = useState(tool.ws ?? ws[0]?.id ?? "");
  const [input, setInput] = useState(() => JSON.stringify(Object.fromEntries(tool.params.map((p) => [p.name, p.type === "number" ? 0 : p.type === "boolean" ? false : ""])), null, 2));
  const [out, setOut] = useState<{ ok: boolean; output: string; exit?: number; status?: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    let parsed: unknown;
    try { parsed = JSON.parse(input || "{}"); } catch { toast("The input is not valid JSON", true); return; }
    setBusy(true); setOut(null);
    try { setOut(await rpc(devId, "tools.run", { ws: wsId, id: tool.id, input: parsed })); } catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  return (
    <Sheet title={`Test ${tool.name}`} large scrollable onClose={onClose}>
      <div class="stack">
        <p class="faint xs">This really runs it on the device{tool.kind === "http" ? " (the request is sent)" : ""}.</p>
        <Field label="Workspace (working folder)"><Select value={wsId} onChange={setWs} options={ws.map((w) => ({ value: w.id, label: w.name }))} empty="No workspaces" /></Field>
        <Field label="Input (JSON)"><textarea class="mono" rows={5} value={input} onInput={(e) => setInput(e.currentTarget.value)} /></Field>
        <div class="row"><Button primary icon="play" disabled={busy || !wsId} onClick={() => void run()}>{busy ? "Running…" : "Run"}</Button></div>
        {out && <div><div class="row"><span class="eyebrow">Result</span><Badge tone={out.ok ? "ok" : "danger"}>{out.ok ? "OK" : "Failed"}{out.exit !== undefined ? ` · exit ${out.exit}` : out.status ? ` · HTTP ${out.status}` : ""}</Badge></div><pre class="codeblock tool-out">{out.output || "(no output)"}</pre></div>}
      </div>
    </Sheet>
  );
}

// ---------------- schedules ----------------
const localInput = (ms: number) => { const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000); return d.toISOString().slice(0, 16); };
type SDraft = { id?: string; ws: string; agent: string; title: string; prompt: string; at: string; every: string; thread?: string; keepThread: boolean; enabled: boolean };

function SchedulesList({ devId, ws, wsName }: { devId: string; ws: Ws[]; wsName: (id?: string) => string }) {
  const list = useLoad(() => rpc<Schedule[]>(devId, "schedule.list"), [devId], 15_000, (e) => e.t === "changed" && e.dev === devId && e.ev === "chat");
  const agents = useLoad(() => rpc<AgentInfo[]>(devId, "agents.detect"), [devId]);
  const installed = (agents.data ?? []).filter((a) => a.installed && a.sessions !== false);
  const [edit, setEdit] = useState<SDraft | null>(null);
  const act = async (label: string, method: string, params: Record<string, unknown>) => {
    try { await rpc(devId, method, params); if (label) toast(label); list.reload(); } catch (e) { toast((e as Error).message, true); }
  };
  const toggle = (s: Schedule) => act("", "schedule.save", { id: s.id, ws: s.ws, agent: s.agent, title: s.title, prompt: s.prompt, at: s.at, ...(s.every ? { every: s.every } : {}), ...(s.thread ? { thread: s.thread } : {}), ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}), enabled: !s.enabled });
  if (list.error) return isMissing(list.error) ? <Notice tone="warn">This device's daemon is too old for schedules. Update it first.</Notice> : <ErrorBox msg={list.error} retry={list.reload} />;
  if (!list.data) return <Spinner />;
  const agentName = (id: string) => agents.data?.find((a) => a.id === id)?.name ?? id;
  return (
    <>
      <div class="row"><p class="faint small grow">Send a prompt to an agent at a set time, once or repeatedly. Agents can also schedule their own follow-ups.</p>
        <Button sm primary icon="plus" disabled={!ws.length || !installed.length} onClick={() => setEdit({ ws: ws[0]?.id ?? "", agent: installed[0]?.id ?? "", title: "", prompt: "", at: localInput(Date.now() + 3600_000), every: "", keepThread: false, enabled: true })}>Add</Button></div>
      {list.data.length === 0 ? <Card><Empty icon="history" title="Nothing scheduled">
        <p class="small">Nightly dependency checks, a morning summary of open issues, or “check the deploy in 30 minutes”.</p>
      </Empty></Card> : <div class="list">{list.data.map((s) => (
        <div class={"item" + (s.enabled ? "" : " item-off")} key={s.id}>
          <div class="item-lead grow"><Icon name="history" size={16} />
            <div class="item-main"><div class="item-title">{s.title}</div>
              <div class="item-sub">{wsName(s.ws)} · {agentName(s.agent)} · {s.enabled ? `next ${new Date(s.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "paused"}{s.every ? ` · ${everyText(s.every)}` : ""}</div>
              <div class="tool-badges">{s.createdBy === "agent" && <Badge tone="accent">by agent</Badge>}{s.thread && <a class="badge" href={href(["d", devId, "w", s.ws, "agent", "chat"], { t: s.thread })}>conversation</a>}{s.runs > 0 && <Badge>ran {s.runs}× · {ago(s.lastRun ?? 0)}</Badge>}{s.lastResult && s.lastResult !== "started" && <Badge tone="warn">{s.lastResult}</Badge>}</div></div></div>
          <div class="item-end">
            <IconButton icon={s.enabled ? "stop" : "play"} label={s.enabled ? "Pause" : "Resume"} onClick={() => void toggle(s)} />
            <IconButton icon="send" label="Run now" onClick={() => void act("Started", "schedule.run", { id: s.id })} />
            <IconButton icon="pencil" label="Edit" onClick={() => setEdit({ id: s.id, ws: s.ws, agent: s.agent, title: s.title, prompt: s.prompt, at: localInput(s.at), every: s.every ? String(s.every) : "", thread: s.thread, keepThread: !!s.thread, enabled: s.enabled })} />
            <IconButton icon="trash" label="Delete" onClick={() => { if (confirm(`Delete schedule “${s.title}”?`)) void act("Deleted", "schedule.delete", { id: s.id }); }} />
          </div>
        </div>
      ))}</div>}
      {edit && <ScheduleEditor devId={devId} ws={ws} agents={installed} draft={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); list.reload(); }} />}
    </>
  );
}

const REPEAT: [string, string][] = [["", "Once"], ["60", "Every hour"], ["360", "Every 6 hours"], ["1440", "Every day"], ["10080", "Every week"], ["custom", "Custom…"]];
function ScheduleEditor({ devId, ws, agents, draft, onClose, onSaved }: { devId: string; ws: Ws[]; agents: AgentInfo[]; draft: SDraft; onClose: () => void; onSaved: () => void }) {
  const [d, setD] = useState(draft);
  const [custom, setCustom] = useState(!!draft.every && !REPEAT.some(([v]) => v === draft.every));
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<SDraft>) => setD({ ...d, ...p });
  const every = d.every ? Number(d.every) : 0;
  const at = Date.parse(d.at);
  const valid = !!d.ws && !!d.agent && !!d.prompt.trim() && Number.isFinite(at) && (!every || (every >= 5 && every <= 10080));
  const save = async () => {
    setBusy(true);
    try {
      await rpc(devId, "schedule.save", { ...(d.id ? { id: d.id } : {}), ws: d.ws, agent: d.agent, title: d.title.trim(), prompt: d.prompt.trim(), at, ...(every ? { every } : {}), ...(d.keepThread && d.thread ? { thread: d.thread } : {}), enabled: d.enabled });
      toast("Schedule saved"); onSaved();
    } catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  return (
    <Sheet title={d.id ? "Edit schedule" : "Schedule an agent run"} large scrollable onClose={onClose}>
      <div class="stack">
        <div class="grid2">
          <Field label="Workspace"><Select value={d.ws} onChange={(v) => set({ ws: v })} options={ws.map((w) => ({ value: w.id, label: w.name }))} /></Field>
          <Field label="Agent"><Select value={d.agent} onChange={(v) => set({ agent: v })} options={agents.map((a) => ({ value: a.id, label: a.name }))} /></Field>
        </div>
        <Field label="Title"><input value={d.title} maxLength={80} placeholder="Nightly dependency check" onInput={(e) => set({ title: e.currentTarget.value })} /></Field>
        <Field label="Prompt"><textarea rows={5} maxLength={8000} value={d.prompt} placeholder="Check for outdated dependencies and notify me if any have security advisories." onInput={(e) => set({ prompt: e.currentTarget.value })} /></Field>
        <div class="grid2">
          <Field label={every ? "First run" : "Run at"}><input type="datetime-local" value={d.at} onInput={(e) => set({ at: e.currentTarget.value })} /></Field>
          <Field label="Repeat"><Select value={custom ? "custom" : d.every} onChange={(v) => { if (v === "custom") { setCustom(true); set({ every: d.every || "30" }); } else { setCustom(false); set({ every: v }); } }} options={REPEAT.map(([value, label]) => ({ value, label }))} /></Field>
        </div>
        {custom && <Field label="Every (minutes)" hint="5 to 10080"><input inputMode="numeric" value={d.every} onInput={(e) => set({ every: e.currentTarget.value.replace(/\D/g, "") })} /></Field>}
        {d.thread && <label class="cbx"><input type="checkbox" checked={d.keepThread} onChange={(e) => set({ keepThread: e.currentTarget.checked })} />Continue the same conversation</label>}
        <p class="faint xs">Runs on the device even when no dashboard is open, while agent sessions are enabled there. If the agent is busy, it waits and tries again.</p>
        <div class="row"><Button primary disabled={busy || !valid} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</Button><Button onClick={onClose}>Cancel</Button></div>
      </div>
    </Sheet>
  );
}

// ---------------- docs ----------------
function HowItWorks({ devId }: { devId: string }) {
  const origin = location.origin;
  return (
    <div class="stack prose-sm">
      <Card>
        <h3>The Doroko bridge</h3>
        <p class="small">Every agent Doroko starts (chat, single runs, continuous development) gets a private link back to Doroko: a small HTTP API on the device's loopback, with a token that only works while that reply runs. A few lines naming what is available are added to the agent's instructions; the docs are small linked skills (<code>GET /skill</code> is the index, <code>GET /skill/ask</code> one topic with its enforced rules), and every API answer links its skill. Claude Code and opencode also get it as an MCP server named <code>doroko</code>, so the functions show up as native tools.</p>
        <dl class="kv">
          <dt>Ask</dt><dd>A question card with buttons in the conversation; the agent waits for your answer. Also in your inbox.</dd>
          <dt>Notify</dt><dd>Milestones and problems, in the conversation, your inbox and (if allowed) a browser notification.</dd>
          <dt>Progress</dt><dd>A live progress bar under the reply.</dd>
          <dt>Schedule</dt><dd>The agent books its own follow-up run (“check the deploy in 30 minutes”).</dd>
          <dt>Tools</dt><dd>Your scripts and web requests, with secrets kept on the device.</dd>
          <dt>Skills</dt><dd>Your written instructions, read on demand.</dd>
        </dl>
        <p class="faint xs">The bridge listens on 127.0.0.1 only, refuses browsers, and each token dies with its reply. Questions are only offered in chat, where someone can answer.</p>
      </Card>
      <Card>
        <h3>Add tools from scripts</h3>
        <p class="small">Tools and schedules are ordinary Doroko API calls, so you can manage them with the same signed-in session the dashboard uses (cookie, <code>Origin</code> and <code>X-CSRF-Token</code> headers):</p>
        <pre class="codeblock">{`POST ${origin}/api/devices/${devId}/rpc
{"method": "tools.save", "params": {
  "kind": "script", "name": "run_tests", "description": "Run the test suite",
  "command": ["npm", "test", "--", "{{filter}}"],
  "params": [{"name": "filter", "type": "string", "description": "test name filter", "required": false}]
}}`}</pre>
        <p class="faint xs">Methods: tools.list, tools.save, tools.delete, tools.run, schedule.list, schedule.save, schedule.delete, schedule.run, chat.answer.</p>
      </Card>
    </div>
  );
}
