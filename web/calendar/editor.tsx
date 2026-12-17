import { useState } from "preact/hooks";
import type { ThreadSummary } from "../../shared/agentchat.ts";
import { CAL_LIMITS, type CalEvent } from "../../shared/calendar.ts";
import { api, rpc, toast, useLoad } from "../api.ts";
import { useAgentChoice } from "../chat/picker.tsx";
import { Button, Field, Select, Sheet } from "../ui.tsx";
import { type Directory, type Place, TargetPicker, samePlace } from "./directory.tsx";
import { addDays, everyText, localInput, startOfDay } from "./model.ts";

export type Draft = {
  id?: string; title: string; notes: string; prompt: string; place: Place; at: number; every: string; enabled: boolean;
  /** The conversation to continue ("" starts a new one). */
  thread: string;
  context: { dev: string; thread: string; title: string } | null;
  model?: string; effort?: string;
};
const QUARTER = 900_000;
export const newDraft = (o: Partial<Draft> = {}): Draft => ({
  title: "", notes: "", prompt: "", place: { dev: "", ws: "", agent: "" }, at: Math.ceil((Date.now() + 3600_000) / QUARTER) * QUARTER, every: "", enabled: true, thread: "", context: null, ...o,
});
export const editDraft = (e: CalEvent): Draft => ({
  id: e.id, title: e.title, notes: e.notes, prompt: e.prompt, place: { dev: e.target.dev, ws: e.target.ws, agent: e.target.agent }, at: e.nextAt ?? e.at, every: e.every ? String(e.every) : "", enabled: e.enabled,
  thread: e.target.thread ?? "", context: e.context ?? null, model: e.target.model, effort: e.target.effort,
});

const REPEATS = ["60", "360", "1440", "10080"];
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const atNine = (day: number) => new Date(day).setHours(9, 0, 0, 0);

/** Plan (or change) an agent task: what, when, who, and which conversation it continues or is given as context. */
export function EventEditor({ dir, draft, onClose, onSaved }: { dir: Directory; draft: Draft; onClose: () => void; onSaved: () => void }) {
  const [d, setD] = useState(draft);
  const [custom, setCustom] = useState(!!draft.every && !REPEATS.includes(draft.every));
  const [busy, setBusy] = useState("");
  const set = (p: Partial<Draft>) => setD((cur) => ({ ...cur, ...p }));
  const online = !!dir.devices.find((x) => x.id === d.place.dev)?.online;
  const choice = useAgentChoice(d.place.dev, dir.agents(d.place.dev), d.place.agent);
  const threads = useLoad(() => (online ? rpc<ThreadSummary[]>(d.place.dev, "chat.threads") : Promise.resolve([])), [d.place.dev, online]);
  const open = (threads.data ?? []).filter((t) => !t.handedOver);
  const here = open.filter((t) => t.ws === d.place.ws && t.agent === d.place.agent);
  const every = d.every ? Number(d.every) : 0, keepsModel = d.place.agent === draft.place.agent;
  const valid = !!d.prompt.trim() && !!d.place.dev && !!d.place.ws && !!d.place.agent && (!every || (every >= CAL_LIMITS.minEvery && every <= CAL_LIMITS.maxEvery));

  const body = () => ({
    title: d.title.trim(), notes: d.notes, prompt: d.prompt.trim(), at: d.at, ...(every ? { every } : {}), enabled: d.enabled,
    target: { ...d.place, ...(choice.options.model ? choice.options : keepsModel ? { ...(d.model ? { model: d.model } : {}), ...(d.effort ? { effort: d.effort } : {}) } : {}), ...(d.thread ? { thread: d.thread } : {}) },
    ...(d.context ? { context: { dev: d.context.dev, thread: d.context.thread } } : {}),
  });
  const act = async (what: string, done: string, path: string, method: string, data?: unknown) => {
    setBusy(what);
    try {
      const r = await api<{ error?: string }>(path, method, data);
      if (!r.ok) throw new Error(r.data?.error ?? "That did not work");
      toast(done); onSaved(); onClose();
    } catch (e) { toast((e as Error).message, true); setBusy(""); }
  };
  const self = `/api/calendar/${d.id}`;
  const save = () => act("save", d.id ? "Saved" : d.at <= Date.now() ? "Added to the queue" : "Scheduled", d.id ? self : "/api/calendar", d.id ? "PATCH" : "POST", body());

  const quick: [string, () => number][] = [["Now", () => Date.now()], ["In 1 hour", () => Date.now() + 3600_000], ["Tomorrow 9:00", () => atNine(addDays(startOfDay(Date.now()), 1))]];
  const contextKey = d.context ? `${d.context.dev}/${d.context.thread}` : "";
  const contexts = open.filter((t) => t.id !== d.thread && t.turns > 0).map((t) => ({ value: `${d.place.dev}/${t.id}`, label: t.title }));
  // one the lists do not show (on another device, or its device is offline) stays selectable
  if (d.context && !contexts.some((c) => c.value === contextKey)) contexts.unshift({ value: contextKey, label: d.context.title });

  return (
    <Sheet title={d.id ? "Edit task" : "Schedule a task"} large scrollable onClose={onClose}>
      <div class="stack">
        <Field label="Task" id="cal-prompt"><textarea id="cal-prompt" rows={4} maxLength={CAL_LIMITS.prompt} value={d.prompt} placeholder="Check for outdated dependencies and notify me about security advisories." onInput={(e) => set({ prompt: e.currentTarget.value })} /></Field>
        <Field label="Title (optional)" id="cal-title"><input id="cal-title" value={d.title} maxLength={CAL_LIMITS.title} placeholder={d.prompt.split("\n")[0]!.slice(0, 60) || "Dependency check"} onInput={(e) => set({ title: e.currentTarget.value })} /></Field>
        <div class="cal-quick" role="group" aria-label="When">{quick.map(([label, at]) => <Button sm key={label} onClick={() => set({ at: at() })}>{label}</Button>)}</div>
        <div class="grid2">
          <Field label={every ? "Next run" : "When"} id="cal-at"><input id="cal-at" type="datetime-local" value={localInput(d.at)} onInput={(e) => { const t = Date.parse(e.currentTarget.value); if (Number.isFinite(t)) set({ at: t }); }} /></Field>
          <Field label="Repeat"><Select label="Repeat" value={custom ? "custom" : d.every} onChange={(v) => { setCustom(v === "custom"); set({ every: v === "custom" ? d.every || "30" : v }); }}
            options={[{ value: "", label: "Once" }, ...REPEATS.map((v) => ({ value: v, label: capital(everyText(Number(v))) })), { value: "custom", label: "Custom…" }]} /></Field>
        </div>
        {custom && <Field label="Every (minutes)" id="cal-every" hint={`${CAL_LIMITS.minEvery} to ${CAL_LIMITS.maxEvery}`}><input id="cal-every" inputMode="numeric" value={d.every} onInput={(e) => set({ every: e.currentTarget.value.replace(/\D/g, "") })} /></Field>}
        <TargetPicker dir={dir} value={d.place} choice={choice} keepModel={keepsModel ? d.model : undefined} onChange={(place) => set({ place, ...(samePlace(place, d.place) ? {} : { thread: "" }) })} />
        <div class="grid2">
          <Field label="Conversation"><Select label="Conversation" search value={d.thread} onChange={(v) => set({ thread: v, ...(v && d.context?.thread === v ? { context: null } : {}) })}
            options={[{ value: "", label: "Start a new one" }, ...here.map((t) => ({ value: t.id, label: t.title })), ...(d.thread && !here.some((t) => t.id === d.thread) ? [{ value: d.thread, label: "Current conversation" }] : [])]} /></Field>
          <Field label="Share as context" hint={d.context ? "Its transcript is copied now and given to the agent." : undefined}><Select label="Share as context" search value={contextKey}
            onChange={(v) => { const [dev, thread] = v.split("/"); set({ context: v ? { dev: dev!, thread: thread!, title: contexts.find((c) => c.value === v)?.label ?? "conversation" } : null }); }}
            options={[{ value: "", label: "Nothing" }, ...contexts]} /></Field>
        </div>
        <p class="faint xs">It joins the agent's queue at that time and starts as soon as the agent is free. If the device is offline or busy, it waits for up to a day.</p>
        <div class="cal-actions">
          <Button primary disabled={!!busy || !valid} onClick={() => void save()}>{busy === "save" ? "Saving…" : d.id ? "Save" : "Schedule"}</Button>
          {d.id ? <>
            <Button icon="play" disabled={!!busy} onClick={() => void act("run", "Added to the queue", `${self}/run`, "POST", {})}>Run now</Button>
            <Button disabled={!!busy || !valid} onClick={() => void act("pause", d.enabled ? "Paused" : "Resumed", self, "PATCH", { ...body(), enabled: !d.enabled })}>{d.enabled ? "Pause" : "Resume"}</Button>
            <Button danger ghost icon="trash" disabled={!!busy} onClick={() => { if (confirm("Delete this task? Runs still waiting in the queue are cancelled.")) void act("del", "Deleted", self, "DELETE"); }}>Delete</Button>
          </> : <Button onClick={onClose}>Cancel</Button>}
        </div>
      </div>
    </Sheet>
  );
}
