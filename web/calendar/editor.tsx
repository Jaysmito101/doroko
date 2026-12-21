import { useState } from "preact/hooks";
import type { ThreadSummary } from "../../shared/agentchat.ts";
import { CAL_LIMITS, type CalEvent } from "../../shared/calendar.ts";
import { rpc, toast, useLoad } from "../api.ts";
import { deleteTask, runNow, saveTask } from "./devices.ts";
import { useAgentChoice } from "../chat/picker.tsx";
import { Button, Disclosure, Field, Notice, Select, Sheet } from "../ui.tsx";
import { type Directory, type Place, TargetPicker, samePlace, targetText, usePlaceDefaults } from "./directory.tsx";
import { addDays, everyText, localInput, startOfDay } from "./model.ts";

export type Draft = {
  id?: string; title: string; notes: string; prompt: string; place: Place; at: number; every: string; enabled: boolean;
  /** The conversation to continue ("" starts a new one). */
  thread: string;
  context: { dev: string; thread: string; title: string } | null;
  model?: string; effort?: string;
  /** The task as its device holds it (when editing). */
  orig?: CalEvent;
};
const QUARTER = 900_000;
export const newDraft = (o: Partial<Draft> = {}): Draft => ({
  title: "", notes: "", prompt: "", place: { dev: "", ws: "", agent: "" }, at: Math.ceil((Date.now() + 3600_000) / QUARTER) * QUARTER, every: "", enabled: true, thread: "", context: null, ...o,
});
export const editDraft = (e: CalEvent): Draft => ({
  id: e.id, title: e.title, notes: e.notes, prompt: e.prompt, place: { dev: e.target.dev, ws: e.target.ws, agent: e.target.agent }, at: e.nextAt ?? e.at, every: e.every ? String(e.every) : "", enabled: e.enabled,
  thread: e.target.thread ?? "", context: e.context ?? null, model: e.target.model, effort: e.target.effort, orig: e,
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
  const changePlace = (place: Place) => set({ place, ...(samePlace(place, d.place) ? {} : { thread: "" }) });
  usePlaceDefaults(dir, d.place, changePlace);
  const choice = useAgentChoice(d.place.dev, dir.agents(d.place.dev), d.place.agent);
  const threads = useLoad(() => (online ? rpc<ThreadSummary[]>(d.place.dev, "chat.threads") : Promise.resolve([])), [d.place.dev, online]);
  const open = (threads.data ?? []).filter((t) => !t.handedOver);
  const here = open.filter((t) => t.ws === d.place.ws && t.agent === d.place.agent);
  const every = d.every ? Number(d.every) : 0, keepsModel = d.place.agent === draft.place.agent;
  const valid = !!d.prompt.trim() && !!d.place.dev && !!d.place.ws && !!d.place.agent && (!every || (every >= CAL_LIMITS.minEvery && every <= CAL_LIMITS.maxEvery));

  const body = (enabled = d.enabled) => ({
    ...(d.id ? { id: d.id } : {}), title: d.title.trim(), notes: d.notes, prompt: d.prompt.trim(), at: d.at, ...(every ? { every } : {}), enabled,
    target: { ...d.place, ...(choice.options.model ? choice.options : keepsModel ? { ...(d.model ? { model: d.model } : {}), ...(d.effort ? { effort: d.effort } : {}) } : {}), ...(d.thread ? { thread: d.thread } : {}) },
    ...(d.context ? { context: { dev: d.context.dev, thread: d.context.thread } } : {}),
  });
  /** Everything goes straight to the device that runs the task, over the tab's encrypted channel to it. */
  const act = async (what: string, done: string, run: () => Promise<unknown>) => {
    setBusy(what);
    try { await run(); toast(done); onSaved(); onClose(); }
    catch (e) { toast((e as Error).message, true); setBusy(""); }
  };
  const save = () => act("save", d.id ? "Saved" : d.at <= Date.now() ? "Added to the queue" : "Scheduled", () => saveTask(body(), d.orig));

  const quick: [string, () => number][] = [["Now", () => Date.now()], ["In 1 hour", () => Date.now() + 3600_000], ["Tomorrow 9:00", () => atNine(addDays(startOfDay(Date.now()), 1))]];
  return (
    <Sheet title={d.id ? "Edit task" : "Schedule a task"} large scrollable onClose={onClose}>
      <div class="stack">
        <Field label="Task" id="cal-prompt"><textarea id="cal-prompt" rows={4} maxLength={CAL_LIMITS.prompt} value={d.prompt} placeholder="Check for outdated dependencies and notify me about security advisories." onInput={(e) => set({ prompt: e.currentTarget.value })} /></Field>
        <div class="cal-quick" role="group" aria-label="When">{quick.map(([label, at]) => <Button sm key={label} onClick={() => set({ at: at() })}>{label}</Button>)}</div>
        <div class="grid2">
          <Field label={every ? "Next run" : "When"} id="cal-at"><input id="cal-at" type="datetime-local" value={localInput(d.at)} onInput={(e) => { const t = Date.parse(e.currentTarget.value); if (Number.isFinite(t)) set({ at: t }); }} /></Field>
          <Field label="Repeat"><Select label="Repeat" value={custom ? "custom" : d.every} onChange={(v) => { setCustom(v === "custom"); set({ every: v === "custom" ? d.every || "30" : v }); }}
            options={[{ value: "", label: "Once" }, ...REPEATS.map((v) => ({ value: v, label: capital(everyText(Number(v))) })), { value: "custom", label: "Custom…" }]} /></Field>
        </div>
        {custom && <Field label="Every (minutes)" id="cal-every" hint={`${CAL_LIMITS.minEvery} to ${CAL_LIMITS.maxEvery}`}><input id="cal-every" inputMode="numeric" value={d.every} onInput={(e) => set({ every: e.currentTarget.value.replace(/\D/g, "") })} /></Field>}
        <Disclosure title="Runs on" meta={<span class="small truncate">{[targetText(dir, d.place), d.thread ? "continues a conversation" : ""].filter(Boolean).join(" · ")}</span>}>
          <div class="stack">
            <TargetPicker dir={dir} value={d.place} choice={choice} keepModel={keepsModel ? d.model : undefined} onChange={changePlace} />
            <Field label="Conversation"><Select label="Conversation" search value={d.thread} onChange={(v) => set({ thread: v })}
              options={[{ value: "", label: "Start a new one" }, ...here.map((t) => ({ value: t.id, label: t.title })), ...(d.thread && !here.some((t) => t.id === d.thread) ? [{ value: d.thread, label: "Current conversation" }] : [])]} /></Field>
            <Field label="Title (optional)" id="cal-title"><input id="cal-title" value={d.title} maxLength={CAL_LIMITS.title} placeholder={d.prompt.split("\n")[0]!.slice(0, 60) || "Dependency check"} onInput={(e) => set({ title: e.currentTarget.value })} /></Field>
          </div>
        </Disclosure>
        {d.context && <Notice tone="accent" action={<Button sm onClick={() => set({ context: null })}>Remove</Button>}>Includes “{d.context.title}” as context.</Notice>}
        <p class="faint xs">It starts when the agent is free; if the device is offline or busy it waits up to a day. The agent can read your other conversations if you approve.</p>
        <div class="cal-actions">
          <Button primary disabled={!!busy || !valid} onClick={() => void save()}>{busy === "save" ? "Saving…" : d.id ? "Save" : "Schedule"}</Button>
          {d.id ? <>
            <Button icon="play" disabled={!!busy} onClick={() => void act("run", "Added to the queue", () => runNow({ title: d.title.trim() || d.prompt.split("\n")[0]!.slice(0, 60), prompt: d.prompt.trim(), target: body().target }))}>Run now</Button>
            <Button disabled={!!busy || !valid} onClick={() => void act("pause", d.enabled ? "Paused" : "Resumed", () => saveTask(body(!d.enabled), d.orig))}>{d.enabled ? "Pause" : "Resume"}</Button>
            <Button danger ghost icon="trash" disabled={!!busy} onClick={() => { if (confirm("Delete this task? Runs still waiting in the queue are cancelled.")) void act("del", "Deleted", () => deleteTask(d.orig!)); }}>Delete</Button>
          </> : <Button onClick={onClose}>Cancel</Button>}
        </div>
      </div>
    </Sheet>
  );
}
