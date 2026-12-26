import { useState } from "preact/hooks";
import type { ThreadSummary, Turn } from "../../shared/agentchat.ts";
import { discussionCommand, discussionInvite } from "../../shared/discussion.ts";
import { ROUND, type Persona } from "../../shared/persona.ts";
import { rpc, toast } from "../api.ts";
import { Avatar } from "../persona.tsx";
import { Button, IconButton, Sheet, Select } from "../ui.tsx";
import { Composer, type Outgoing } from "./composer.tsx";

export function useDiscussion(dev: string, meta: ThreadSummary | null, turns: Turn[], people: Persona[], refresh: () => void) {
  const room = meta?.discussion, host = meta?.deskOf;
  const [invite, setInvite] = useState<{ members: string[]; text: string; limit: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const enabled = meta?.agents && !meta.agentsOut && !meta.mentor && !meta.handedOver && !room;
  const request = async (data: Record<string, unknown>) => {
    if (!meta || busy) return false;
    setBusy(true);
    try {
      await rpc(dev, "chat.discussion", { thread: meta.id, id: room?.id, ...data });
      setInvite(null); refresh(); return true;
    } catch (e) { toast((e as Error).message, true); refresh(); return false; }
    finally { setBusy(false); }
  };
  const open = () => {
    const previous = host ? [host] : [...new Set(turns.slice().reverse().flatMap((t) => t.guest && t.persona ? [t.persona.id] : []))].slice(0, 2);
    setInvite({ text: "", members: previous.filter((id) => people.some((p) => p.id === id)), limit: ROUND });
  };
  // Explicit requests with named participants can start from the normal message box too.
  const startFromText = (o: Outgoing): Promise<boolean> | undefined => {
    if (!enabled || o.images.length || o.mentions.length) return;
    const proposal = discussionInvite(o.text, people, host);
    if (!proposal) return;
    return request({ action: "start", text: o.text, members: proposal.members, limit: proposal.continuous ? 0 : ROUND });
  };
  const button = enabled && <Button sm class="composer-extra" ghost icon="message" onClick={open}>Discuss</Button>;
  const menu = enabled ? [{ icon: "message" as const, label: "Start discussion", onClick: open }] : [];
  const sheet = invite && enabled && <Sheet title="Start discussion" onClose={() => setInvite(null)} scrollable>
    <form class="stack" onSubmit={(e) => { e.preventDefault(); void request({ action: "start", ...invite }); }}>
      <p class="small muted">Only the topic and new discussion messages are shared. Earlier {host ? "DM" : "chat"} history stays private.</p>
      <textarea aria-label="Discussion topic" placeholder="What should the agents discuss?" rows={3} value={invite.text} maxLength={4000} onInput={(e) => setInvite({ ...invite, text: e.currentTarget.value })} />
      <div class="discussion-picks">{people.map((p) => {
        const selected = invite.members.includes(p.id);
        return <button key={p.id} type="button" class="btn btn-sm" aria-pressed={selected} disabled={p.id === host || (!selected && invite.members.length >= 8)}
          onClick={() => setInvite({ ...invite, members: selected ? invite.members.filter((x) => x !== p.id) : [...invite.members, p.id] })}>
          <Avatar p={p} svg={p.avatar} size={22} />{p.name}
        </button>;
      })}</div>
      <p class="small faint">Choose 2–8 started agents. Each turn uses the speaker’s model and quota.</p>
      <Select label="Discussion length" value={String(invite.limit)} options={[2, ROUND, 12, 24, 0].map((n) => ({ value: String(n), label: n ? n + " replies" : "Until stopped" }))} onChange={(v) => setInvite({ ...invite, limit: Number(v) })} />
      <Button type="submit" primary disabled={busy || invite.members.length < 2 || !invite.text.trim()}>Start discussion</Button>
    </form>
  </Sheet>;
  const [manage, setManage] = useState(false);
  const bar = room && <div class="discussion-bar">
    <button type="button" class="discussion-members" aria-label="Discussion participants" onClick={() => setManage(true)}>
      {room.members.map((m) => <span key={m.id} title={m.name}><Avatar p={m} size={23} svg={people.find((p) => p.id === m.id)?.avatar} /></span>)}
    </button>
    <span class="discussion-status small" role="status">{room.paused ?? room.members[room.next]?.name + " is thinking…"}{room.limit > 0 && <span class="faint"> · {room.replies}/{room.limit}</span>}</span>
    <Button sm disabled={busy} onClick={() => void request({ action: room.paused ? "resume" : "pause" })}>{room.paused ? "Resume" : "Pause"}</Button>
    <Button sm ghost disabled={busy} onClick={() => void request({ action: "end" })}>End</Button>
    {manage && <Sheet title="Participants" onClose={() => setManage(false)} scrollable>
      <div class="stack">{room.members.map((m) => <div key={m.id} class="row"><Avatar p={m} /><span class="grow">{m.name}</span>
        {m.id !== host && <IconButton icon="x" label={"Remove " + m.name} onClick={() => { setManage(false); void request({ action: "remove", member: m.id }); }} />}</div>)}
        <p class="faint small">Removing the last guest ends the discussion.</p>
      </div>
    </Sheet>}
  </div>;
  const composer = room && <Composer key={room.id} id={"discussion-" + room.id} floating textOnly maxLength={4000} placeholder="Message the group…" disabled={busy}
    onSend={(o) => request(discussionCommand(o.text, room.members))} />;
  return { button, menu, sheet, bar, composer, startFromText };
}
