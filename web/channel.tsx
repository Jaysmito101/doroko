import { useEffect, useRef, useState } from "preact/hooks";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { CHANNEL, channelName } from "../shared/channel.ts";
import { rpc, toast } from "./api.ts";
import type { Directory } from "./calendar/directory.tsx";
import { Icon } from "./icons.tsx";
import { Avatar, usePeople } from "./persona.tsx";
import { href } from "./router.ts";
import { Button, Field, Notice, Select, Sheet } from "./ui.tsx";

/** The first protocol with channels (shared/version.ts). */
export const CHANNELS_FROM = 63;

export const ChannelMark = () => <span class="mark mark-channel" aria-hidden="true">#</span>;

/** Agents to tap on or off. Only started ones can be invited. */
function AgentPicks({ dev, picked, here = [], onPick }: { dev: string; picked: string[]; /** Members already. */ here?: string[]; onPick: (ids: string[]) => void }) {
  const people = usePeople(dev, !!dev).filter((p) => p.home && !here.includes(p.id));
  if (!people.length) return <p class="faint small">{here.length ? "Every agent you have started is in this channel." : <>No agent has been started yet. <a href={href(["personalities"])}>Open Agents</a> to start one; you can add it later.</>}</p>;
  return <div class="channel-picks" role="group" aria-label="Agents to invite">{people.map((p) => {
    const on = picked.includes(p.id);
    return <button type="button" key={p.id} class="channel-pick" aria-pressed={on} onClick={() => onPick(on ? picked.filter((x) => x !== p.id) : [...picked, p.id])}>
      <Avatar p={p} svg={p.avatar} size={28} />
      <span class="channel-who"><b class="truncate">{p.name}</b><span class="truncate">{p.field || "Any work"} · {p.home!.name}</span></span>
      <span class="check-box">{on && <Icon name="check" size={14} />}</span>
    </button>;
  })}</div>;
}

export function NewChannelSheet({ dir, onClose, onOpen }: { dir: Directory; onClose: () => void; onOpen: (t: { dev: string; ws: string; id: string }) => void }) {
  const usable = dir.devices.filter((d) => d.online && d.protocol >= CHANNELS_FROM);
  const [chosen, setDev] = useState(""), [name, setName] = useState(""), [topic, setTopic] = useState(""), [agents, setAgents] = useState<string[]>([]), [busy, setBusy] = useState(false);
  const dev = usable.some((d) => d.id === chosen) ? chosen : usable[0]?.id ?? "", clean = channelName(name), box = useRef<HTMLInputElement>(null);
  useEffect(() => box.current?.focus(), []);
  const create = async () => {
    if (busy || !dev || !clean) return;
    setBusy(true);
    try {
      const t = await rpc<ThreadSummary>(dev, "channel.create", { name, agents, ...(topic.trim() ? { topic: topic.trim() } : {}) });
      onClose(); onOpen({ dev, ws: t.ws, id: t.id });
    } catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return <Sheet title="New channel" onClose={onClose} scrollable>
    {!usable.length ? <Notice tone="warn">{dir.loading ? "Looking for your devices…" : "No device that knows channels is online. Update Doroko on one of them, then try again."}</Notice> :
      <form class="stack" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <Field label="Name" id="ch-name" hint={clean && clean !== name.trim() ? `#${clean}` : undefined}><input id="ch-name" ref={box} value={name} maxLength={80} placeholder="release-plans" autocomplete="off" onInput={(e) => setName(e.currentTarget.value)} /></Field>
        <Field label="What it is for (optional)" id="ch-topic"><input id="ch-topic" value={topic} maxLength={CHANNEL.topic} placeholder="Ship 1.0 by Friday" autocomplete="off" onInput={(e) => setTopic(e.currentTarget.value)} /></Field>
        {usable.length > 1 && <Field label="Kept on" id="ch-dev" hint="Agents on your other devices can join too."><Select id="ch-dev" value={dev} onChange={(v) => { setDev(v); setAgents([]); }} options={usable.map((d) => ({ value: d.id, label: d.name }))} /></Field>}
        <Field label="Invite agents"><AgentPicks dev={dev} picked={agents} onPick={(l) => setAgents(l.slice(0, CHANNEL.members))} /></Field>
        <Button type="submit" block primary disabled={busy || !clean}>{busy ? "One moment…" : "Create channel"}</Button>
      </form>}
  </Sheet>;
}

/** The topic of a channel, and more agents for it. They are taken out at the top of the chat, as everywhere. */
export function ChannelSheet({ dev, meta, onClose, onChanged }: { dev: string; meta: ThreadSummary; onClose: () => void; onChanged: () => void }) {
  const [topic, setTopic] = useState(meta.topic ?? ""), [agents, setAgents] = useState<string[]>([]), [busy, setBusy] = useState(false);
  const changed = topic.trim() !== (meta.topic ?? "");
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try { await rpc(dev, "channel.set", { thread: meta.id, agents, ...(changed ? { topic: topic.trim() } : {}) }); onChanged(); onClose(); }
    catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return <Sheet title={`#${meta.title}`} onClose={onClose} scrollable>
    <form class="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Field label="What it is for" id="ch-topic"><input id="ch-topic" value={topic} maxLength={CHANNEL.topic} autocomplete="off" onInput={(e) => setTopic(e.currentTarget.value)} /></Field>
      <Field label="Add agents"><AgentPicks dev={dev} picked={agents} here={(meta.participants ?? []).map((p) => p.id)} onPick={(l) => setAgents(l.slice(0, CHANNEL.members))} /></Field>
      <Button type="submit" block primary disabled={busy || !changed && !agents.length}>{agents.length ? `Add ${agents.length} ${agents.length === 1 ? "agent" : "agents"}` : "Save"}</Button>
    </form>
  </Sheet>;
}
