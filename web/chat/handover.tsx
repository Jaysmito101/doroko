import { useState } from "preact/hooks";
import type { ThreadSummary } from "../../shared/agentchat.ts";
import { toast } from "../api.ts";
import { handover } from "../calendar/devices.ts";
import { AGENT_NAME, type Place, TargetPicker, samePlace, useDirectory, usePlaceDefaults } from "../calendar/directory.tsx";
import { EventEditor, newDraft } from "../calendar/editor.tsx";
import { go, href } from "../router.ts";
import { Button, Field, Notice, Segmented, Sheet } from "../ui.tsx";
import { CarryFiles, useCarry } from "./carryfiles.tsx";
import { useAgentChoice } from "./picker.tsx";

/** Where a conversation lives: the global Chats page when that is where the user is, else the workspace's Agent tab. */
const chatRoute = (global: boolean, dev: string, ws: string, thread: string) => global ? { path: ["c", dev, ws, thread], q: undefined } : { path: ["d", dev, "w", ws, "agent", "chat"], q: { t: thread } };

type Moved = { thread: string; dev: string; ws: string; sourceMarked: boolean; fork?: boolean; error?: string };

/**
 * Move this conversation to another agent, here or on another device: it gets the whole history and carries on. Or fork it: the copy starts
 * from the same history (anywhere, even the same agent and workspace) while the original stays as it is.
 */
export function HandoverSheet({ devId, wsId, meta, mode: initial = "move", global = false, onClose, onDone }: { devId: string; wsId: string; meta: ThreadSummary; global?: boolean; mode?: "move" | "fork"; onClose: () => void; onDone: () => void }) {
  const [mode, setMode] = useState<"move" | "fork">(meta.handedOver ? "fork" : initial);
  const fork = mode === "fork";
  const dir = useDirectory();
  const [place, setPlace] = useState<Place>({ dev: devId, ws: wsId, agent: "" });
  const [note, setNote] = useState(""), [remove, setRemove] = useState(false), [busy, setBusy] = useState(false);
  usePlaceDefaults(dir, place, setPlace, meta.agent);
  const choice = useAgentChoice(place.dev, dir.agents(place.dev), place.agent);
  const same = !fork && samePlace(place, { dev: devId, ws: wsId, agent: meta.agent });
  const online = !!dir.devices.find((d) => d.id === place.dev)?.online;
  const files = useCarry(devId, wsId, place, online, (dev, ws) => setPlace((p) => p.dev === dev ? { ...p, ws } : p), dir.reload), blocked = files.checking || files.cloning || (files.how !== "none" && !!files.look?.busy);
  const send = async () => {
    setBusy(true);
    try {
      // device to device through this tab's encrypted channels: the server never sees the history
      const name = (id: string) => dir.devices.find((d) => d.id === id)?.name ?? id;
      const r = await handover({ from: { dev: devId, ws: wsId, thread: meta.id, device: name(devId) }, to: { ...place, ...choice.options, device: name(place.dev) }, note: note.trim(), removeSource: !fork && remove, fork, files: files.how });
      const f = r.files, came = f ? [f.conflicts.length ? `files in conflict: ${f.conflicts.length}` : `files brought along: ${f.files}`, f.stash && "what was changed there is in a git stash", f.left && `the temporary branch ${f.left} is still on the remote, delete it there`].filter(Boolean).join("; ") : "";
      toast([fork ? "Forked" : r.sourceMarked ? "Handed over" : "Handed over, but the old conversation could not be marked", came].filter(Boolean).join(": "), (!fork && !r.sourceMarked) || !!f?.conflicts.length || !!f?.left);
      onClose(); onDone();
      const at = chatRoute(global, place.dev, place.ws, r.thread);
      go(at.path, at.q);
    } catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return (
    <Sheet title={fork ? "Fork this conversation" : "Hand over to another agent"} large scrollable onClose={onClose}>
      <div class="stack">
        {!meta.handedOver && <Segmented label="Handover or fork" value={mode} onChange={setMode} options={[["move", "Hand over"], ["fork", "Fork"]]} />}
        <p class="small faint">{fork
          ? <>A copy with the whole history so far starts wherever you choose, even right here with the same agent. The original stays as it is{meta.running ? " and keeps working (its current reply is not copied)" : ""}.</>
          : <>The new agent gets the whole conversation and carries on; {AGENT_NAME[meta.agent] ?? meta.agent} stops.</>}</p>
        <TargetPicker dir={dir} value={place} onChange={(p) => { if (p.dev === place.dev && p.ws !== place.ws) files.handPicked(); setPlace(p); }} choice={choice} />
        <CarryFiles carry={files} device={place.dev === devId ? "the other workspace" : dir.devices.find((d) => d.id === place.dev)?.name ?? "the other device"} disabled={busy} />
        <Field label="Instructions (optional)" id="ho-note"><textarea id="ho-note" rows={3} maxLength={8000} value={note} placeholder={fork ? "Leave empty to continue the fork yourself." : "Continue from where it stopped."} onInput={(e) => setNote(e.currentTarget.value)} /></Field>
        {!fork && <label class="cbx"><input type="checkbox" checked={remove} onChange={(e) => setRemove(e.currentTarget.checked)} />Delete the old conversation afterwards</label>}
        {!online && place.dev && !dir.loading && <Notice tone="warn">That device is offline. Both devices must be online for a {fork ? "fork" : "handover"}.</Notice>}
        {same && <p class="faint xs">This is where the conversation is now. Choose another agent, workspace or device.</p>}
        <div class="cal-actions"><Button primary icon="send" disabled={busy || blocked || same || !online || !place.ws || !place.agent} onClick={() => void send()}>{busy ? (fork ? "Forking…" : "Handing over…") : fork ? "Fork" : "Hand over"}</Button><Button onClick={onClose}>Cancel</Button></div>
      </div>
    </Sheet>
  );
}

/** Plan work from a conversation: it continues this conversation unless that is changed in the editor. */
export function FollowUpSheet({ devId, wsId, meta, onClose }: { devId: string; wsId: string; meta: ThreadSummary; onClose: () => void }) {
  const dir = useDirectory();
  return <EventEditor dir={dir} draft={newDraft({ place: { dev: devId, ws: wsId, agent: meta.agent }, thread: meta.id, model: meta.model })} onClose={onClose} onSaved={() => {}} />;
}

/** Shown in place of the composer once a conversation has moved. */
export function HandedOverNotice({ to, global = false }: { to: NonNullable<ThreadSummary["handedOver"]>; global?: boolean }) {
  const at = chatRoute(global, to.dev, to.ws, to.thread);
  return (
    <div class="pad"><Notice tone="accent" action={<a class="btn btn-sm" href={href(at.path, at.q)}>Open</a>}>
      Handed over to <b>{AGENT_NAME[to.agent] ?? to.agent}</b> on {to.device}. It continues there.
    </Notice></div>
  );
}
