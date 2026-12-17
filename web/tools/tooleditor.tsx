import { useState } from "preact/hooks";
import type { CustomToolView, ToolKind, ToolParam } from "../../shared/bridge.ts";
import { rpc, toast } from "../api.ts";
import { Button, Field, IconButton, Segmented, Select, Sheet } from "../ui.tsx";
import { KIND, type Ws } from "./common.ts";

export type Draft = { id?: string; kind: ToolKind; name: string; description: string; ws: string; group: string; pinned: boolean; enabled: boolean; params: ToolParam[]; command: string; timeoutSec: string; url: string; method: "GET" | "POST"; headers: { name: string; value: string; saved: boolean }[]; content: string };
export const blank = (kind: ToolKind): Draft => ({ kind, name: "", description: "", ws: "", group: "", pinned: false, enabled: true, params: [], command: "", timeoutSec: "", url: "", method: "POST", headers: [], content: "" });
export const fromTool = (t: CustomToolView): Draft => ({
  id: t.id, kind: t.kind, name: t.name, description: t.description, ws: t.ws ?? "", group: t.group ?? "", pinned: t.pinned === true, enabled: t.enabled, params: t.params, command: (t.command ?? []).join("\n"),
  timeoutSec: t.timeoutSec ? String(t.timeoutSec) : "", url: t.url ?? "", method: t.method ?? "POST", headers: (t.headerNames ?? []).map((n) => ({ name: n, value: "", saved: true })), content: t.content ?? "",
});

export function ToolEditor({ devId, ws, draft, groups = [], onClose, onSaved }: { devId: string; ws: Ws[]; draft: Draft; groups?: string[]; onClose: () => void; onSaved: () => void }) {
  const [d, setD] = useState(draft);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<Draft>) => setD({ ...d, ...p });
  const setParam = (i: number, p: Partial<ToolParam>) => set({ params: d.params.map((x, j) => (j === i ? { ...x, ...p } : x)) });
  const setHeader = (i: number, p: Partial<Draft["headers"][number]>) => set({ headers: d.headers.map((x, j) => (j === i ? { ...x, ...p } : x)) });
  const save = async () => {
    setBusy(true);
    const body: Record<string, unknown> = { ...(d.id ? { id: d.id } : {}), kind: d.kind, name: d.name.trim(), description: d.description.trim(), enabled: d.enabled, ...(d.ws ? { ws: d.ws } : {}), ...(d.group.trim() ? { group: d.group.trim() } : {}), pinned: d.pinned };
    if (d.kind !== "skill") body.params = d.params.filter((p) => p.name.trim()).map((p) => ({ ...p, name: p.name.trim() }));
    if (d.timeoutSec.trim()) body.timeoutSec = Number(d.timeoutSec);
    if (d.kind === "script") body.command = d.command.split("\n").map((x) => x.trim()).filter(Boolean);
    if (d.kind === "http") { body.url = d.url.trim(); body.method = d.method; body.headers = d.headers.filter((h) => h.name.trim()).map((h) => ({ name: h.name.trim(), ...(h.value || !h.saved ? { value: h.value } : {}) })); }
    if (d.kind === "skill") body.content = d.content;
    try { await rpc(devId, "tools.save", body); toast(d.id ? "Saved" : "Added"); onSaved(); }
    catch (e) { toast((e as Error).message === "invalid request" ? "Check the fields: names are lowercase letters, digits, - and _; URLs must be https (or http on this machine)" : (e as Error).message, true); }
    setBusy(false);
  };
  const valid = (!d.group.trim() || /^[a-z][a-z0-9_-]{0,23}$/.test(d.group.trim())) && /^[a-z][a-z0-9_-]{0,39}$/.test(d.name.trim()) && !d.name.startsWith("doroko") && (d.kind === "script" ? !!d.command.trim() : d.kind === "http" ? !!d.url.trim() : !!d.content.trim());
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
        <div class="grid2">
          <Field label="Group" hint={`Agents browse ${d.kind === "skill" ? "skills" : "tools"} group by group; e.g. deploy, db. Empty: general.`}>
            <input value={d.group} maxLength={24} placeholder="general" list="tool-groups" onInput={(e) => set({ group: e.currentTarget.value.toLowerCase().replace(/[^a-z0-9_-]/g, "") })} />
            <datalist id="tool-groups">{groups.map((g) => <option key={g} value={g} />)}</datalist>
          </Field>
          <div class="field"><label>Visibility</label>
            <label class="cbx"><input type="checkbox" checked={d.pinned} onChange={(e) => set({ pinned: e.currentTarget.checked })} />Pinned: always offered to agents directly</label>
            <label class="cbx"><input type="checkbox" checked={d.enabled} onChange={(e) => set({ enabled: e.currentTarget.checked })} />Enabled</label>
            <div class="hint">With more than 5, only pinned ones are named up front; the rest are found through their group.</div>
          </div>
        </div>
        <div class="row"><Button primary disabled={busy || !valid} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</Button><Button onClick={onClose}>Cancel</Button></div>
      </div>
    </Sheet>
  );
}
