import { useState } from "preact/hooks";
import type { ThreadSummary } from "../../shared/agentchat.ts";
import { api, toast } from "../api.ts";
import { AGENT_NAME, type Place, TargetPicker, samePlace, useDirectory, usePlaceDefaults } from "../calendar/directory.tsx";
import { EventEditor, newDraft } from "../calendar/editor.tsx";
import { go, href } from "../router.ts";
import { Button, Field, Notice, Sheet } from "../ui.tsx";
import { useAgentChoice } from "./picker.tsx";

type Moved = { thread: string; dev: string; ws: string; sourceMarked: boolean; error?: string };

/** Move this conversation to another agent, here or on another device: it gets the whole history and carries on. */
export function HandoverSheet({ devId, wsId, meta, onClose, onDone }: { devId: string; wsId: string; meta: ThreadSummary; onClose: () => void; onDone: () => void }) {
  const dir = useDirectory();
  const [place, setPlace] = useState<Place>({ dev: devId, ws: wsId, agent: "" });
  const [note, setNote] = useState(""), [remove, setRemove] = useState(false), [busy, setBusy] = useState(false);
  usePlaceDefaults(dir, place, setPlace, meta.agent);
  const choice = useAgentChoice(place.dev, dir.agents(place.dev), place.agent);
  const same = samePlace(place, { dev: devId, ws: wsId, agent: meta.agent });
  const online = !!dir.devices.find((d) => d.id === place.dev)?.online;
  const send = async () => {
    setBusy(true);
    try {
      const r = await api<Moved>("/api/handover", "POST", { from: { dev: devId, thread: meta.id }, to: { ...place, ...choice.options }, note: note.trim(), removeSource: remove });
      if (!r.ok) throw new Error(r.data?.error ?? "The handover failed");
      toast(r.data.sourceMarked ? "Handed over" : "Handed over, but the old conversation could not be marked", !r.data.sourceMarked);
      onClose(); onDone();
      go(["d", r.data.dev, "w", r.data.ws, "agent", "chat"], { t: r.data.thread });
    } catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return (
    <Sheet title="Hand over to another agent" large scrollable onClose={onClose}>
      <div class="stack">
        <p class="small faint">The new agent gets the whole conversation and carries on; {AGENT_NAME[meta.agent] ?? meta.agent} stops. Files are not copied: for another device, push your changes first.</p>
        <TargetPicker dir={dir} value={place} onChange={setPlace} choice={choice} />
        <Field label="Instructions (optional)" id="ho-note"><textarea id="ho-note" rows={3} maxLength={8000} value={note} placeholder="Continue from where it stopped." onInput={(e) => setNote(e.currentTarget.value)} /></Field>
        <label class="cbx"><input type="checkbox" checked={remove} onChange={(e) => setRemove(e.currentTarget.checked)} />Delete the old conversation afterwards</label>
        {!online && place.dev && !dir.loading && <Notice tone="warn">That device is offline. Both devices must be online for a handover.</Notice>}
        {same && <p class="faint xs">This is where the conversation is now. Choose another agent, workspace or device.</p>}
        <div class="cal-actions"><Button primary icon="send" disabled={busy || same || !online || !place.ws || !place.agent} onClick={() => void send()}>{busy ? "Handing over…" : "Hand over"}</Button><Button onClick={onClose}>Cancel</Button></div>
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
export function HandedOverNotice({ to }: { to: NonNullable<ThreadSummary["handedOver"]> }) {
  return (
    <div class="pad"><Notice tone="accent" action={<a class="btn btn-sm" href={href(["d", to.dev, "w", to.ws, "agent", "chat"], { t: to.thread })}>Open</a>}>
      Handed over to <b>{AGENT_NAME[to.agent] ?? to.agent}</b> on {to.device}. It continues there.
    </Notice></div>
  );
}
