import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { DEFAULT_RULES, type Rules } from "../shared/channelflow.ts";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { CHANNEL, type ChannelWorkspace, type WorkspaceInfo, channelName, repoMatch, workspaceInfo } from "../shared/channel.ts";
import { rpc, toast } from "./api.ts";
import { type Directory, useDirectory } from "./calendar/directory.tsx";
import { lookAt } from "./calendar/carry.ts";
import { Icon } from "./icons.tsx";
import { Avatar, usePeople } from "./persona.tsx";
import { href } from "./router.ts";
import { Button, Disclosure, Field, IconButton, Notice, Segmented, Select, Sheet } from "./ui.tsx";

/** The first protocol with channels (shared/version.ts). */
export const CHANNELS_FROM = 63;
const WORKSPACES_FROM = 65;
const FLOW_FROM = 66;
const LEAD_FROM = 71;
const PULLS_FROM = 75;

const workspaceKey = (w: ChannelWorkspace) => w.dev + "/" + w.ws;
const cleanLinks = (links: ChannelWorkspace[]) => links.map(({ role, direct, pr, ...w }) => ({ ...w, ...(role?.trim() ? { role: role.trim() } : {}), ...(direct ? { direct } : pr ? { pr } : {}) }));

function ReviewRules({ rules, members, onChange }: { rules: Rules; members: { id: string; name: string }[]; onChange: (rules: Rules) => void }) {
  return <div class="stack">
    <Field label="Review approvals required" hint="Whoever does the work tests it first."><input type="number" aria-label="Review approvals required" min={0} max={30} value={rules.reviews}
      onInput={(e) => onChange({ ...rules, reviews: Math.min(30, Math.max(0, Number(e.currentTarget.value) || 0)) })} /></Field>
    <label><input type="checkbox" checked={rules.owner} onChange={(e) => onChange({ ...rules, owner: e.currentTarget.checked })} /> Require my approval</label>
    {members.length > 0 && <fieldset>
      <legend>Reviewers</legend>
      <p class="faint small">Leave empty to allow any member.</p>
      {members.map((m) => <label class="board-role" key={m.id}><input type="checkbox" checked={rules.reviewers.includes(m.id)} onChange={(e) => {
        onChange({ ...rules, reviewers: e.currentTarget.checked ? [...rules.reviewers, m.id] : rules.reviewers.filter((x) => x !== m.id) });
      }} /> {m.name}</label>)}
    </fieldset>}
  </div>;
}

/** Who runs the channel's board. */
const LeadPick = ({ people, value, onChange }: { people: { id: string; name: string }[]; value: string; onChange: (id: string) => void }) =>
  <Field label="Coordinator" id="ch-lead" hint="Makes and hands out the cards, follows up on them, and brings decisions to you.">
    <Select id="ch-lead" value={value} onChange={onChange} options={[{ value: "", label: "Nobody" }, ...people.map((p) => ({ value: p.id, label: p.name }))]} /></Field>;

/** How finished cards get into the project. A pull request needs the GitHub CLI on the workspace's device, which is asked here. */
function FinishPick({ w, onChange }: { w: ChannelWorkspace; onChange: (pr: boolean) => void }) {
  const [can, setCan] = useState<{ ok: boolean; why?: string; repo?: string }>();
  useEffect(() => {
    let current = true;
    void rpc<{ ok: boolean; why?: string; repo?: string }>(w.dev, "git.pr.ready", { ws: w.ws }).catch((e) => ({ ok: false, why: (e as Error).message })).then((r) => { if (current) setCan(r); });
    return () => { current = false; };
  }, [w.dev, w.ws]);
  return <div class="channel-finish">
    {(can?.ok || w.pr) && <Segmented label={"When a card in " + w.name + " is approved"} value={w.pr ? "pr" : "merge"} options={[["merge", "Merge here"], ["pr", "Pull request"]]} onChange={(v) => onChange(v === "pr")} />}
    <p class="small faint">{!can ? "Checking for pull requests…" : !can.ok ? `Pull requests are not available: ${can.why}.` : w.pr ? `Doroko opens a pull request on ${can.repo}, and the card is done with that.` : "The coordinator merges the card on this device. Nothing is pushed."}</p>
  </div>;
}

function WorkspacePicks({ dir, links, onChange, pulls }: { dir: Directory; /** The channel's device knows pull requests. */ pulls: boolean; links: ChannelWorkspace[]; onChange: (links: ChannelWorkspace[]) => void }) {
  const [info, setInfo] = useState<Record<string, WorkspaceInfo | null>>({});
  const available = dir.devices.filter((d) => d.online && d.protocol >= WORKSPACES_FROM);
  const choices = available.flatMap((d) => dir.ws(d.id).map((w) => ({ dev: d.id, device: d.name, ws: w.id, name: w.name })))
    .filter((w) => !links.some((x) => workspaceKey(x) === workspaceKey(w)));
  const online = links.filter((w) => available.some((d) => d.id === w.dev));
  useEffect(() => {
    let current = true;
    for (const w of online) {
      const key = workspaceKey(w);
      if (info[key]) continue;
      void lookAt(w).then(workspaceInfo).catch(() => null).then((result) => {
        if (current) setInfo((old) => ({ ...old, [key]: result }));
      });
    }
    return () => { current = false; };
  }, [online.map(workspaceKey).join(",")]);
  return <div class="stack">
    {links.length < CHANNEL.workspaces && <Select label="Link workspace" value="" placeholder="Link a workspace…" search
      empty={dir.loading ? "Loading…" : "No more online workspaces"} options={choices.map((w) => ({ value: workspaceKey(w), label: w.name + " · " + w.device }))}
      onChange={(value) => { const w = choices.find((x) => workspaceKey(x) === value); if (w) onChange([...links, w]); }} />}
    {links.map((w) => {
      const key = workspaceKey(w), result = info[key];
      const matches = online.flatMap((other) => {
        const match = other !== w && repoMatch(result ?? undefined, info[workspaceKey(other)] ?? undefined);
        return match ? [match + " with " + other.name + " on " + other.device] : [];
      });
      const state = !online.includes(w) ? "Device unavailable" : result === undefined ? "Checking Git…" : !result ? "Workspace unavailable"
        : !result.repo ? "No Git repository" : [result.branch || "Detached HEAD", result.busy && "Busy", ...matches].filter(Boolean).join(" · ");
      return <div key={key} class="channel-workspace">
        <div><b>{w.name} · {w.device}</b><div class="small faint">{state}</div></div>
        <IconButton icon="x" label={"Unlink " + w.name + " on " + w.device} onClick={() => onChange(links.filter((x) => x !== w))} />
        <input value={w.role ?? ""} aria-label={"Role of " + w.name + " on " + w.device} maxLength={CHANNEL.role}
          placeholder="Role (optional), e.g. Frontend" onInput={(e) => { const role = e.currentTarget.value; onChange(links.map((x) => x === w ? { ...w, role } : x)); }} />
        {result?.repo && <label class="channel-copies small"><input type="checkbox" checked={!w.direct} onChange={(e) => { const { direct: _, pr: _pr, ...rest } = w; onChange(links.map((x) => x === w ? e.currentTarget.checked ? rest : { ...rest, direct: true } : x)); }} /> Own branch for each card</label>}
        {result?.repo && !w.direct && pulls && available.some((d) => d.id === w.dev && d.protocol >= PULLS_FROM) && <FinishPick w={w} onChange={(on) => { const { pr: _, ...rest } = w; onChange(links.map((x) => x === w ? on ? { ...rest, pr: true } : rest : x)); }} />}
      </div>;
    })}
  </div>;
}

function WorkspaceSection(props: Parameters<typeof WorkspacePicks>[0]) {
  return <Disclosure title="Workspaces" meta={props.links.length ? props.links.length + " linked" : "Optional"}>
    <WorkspacePicks {...props} />
  </Disclosure>;
}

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

/** Above the list, which can be long, and in sight while it scrolls: how many are chosen, and the button that finishes it. */
const PicksBar = ({ title, n, children }: { title: string; n: number; children: ComponentChildren }) => <div class="picks-bar"><b>{title}</b>{n > 0 && <span class="faint">{n} chosen</span>}{children}</div>;

export function NewChannelSheet({ dir, onClose, onOpen }: { dir: Directory; onClose: () => void; onOpen: (t: { dev: string; ws: string; id: string }) => void }) {
  const [links, setLinks] = useState<ChannelWorkspace[]>([]);
  const [rules, setRules] = useState<Rules>(DEFAULT_RULES);
  const usable = dir.devices.filter((d) => d.online && d.protocol >= CHANNELS_FROM);
  const [chosen, setDev] = useState(""), [name, setName] = useState(""), [topic, setTopic] = useState(""), [agents, setAgents] = useState<string[]>([]), [busy, setBusy] = useState(false), [lead, setLead] = useState("");
  const dev = usable.some((d) => d.id === chosen) ? chosen : usable[0]?.id ?? "", clean = channelName(name), box = useRef<HTMLInputElement>(null);
  useEffect(() => box.current?.focus(), []);
  const invited = usePeople(dev, !!dev).filter((p) => agents.includes(p.id)), leads = usable.some((d) => d.id === dev && d.protocol >= LEAD_FROM);
  const canLink = usable.some((d) => d.id === dev && d.protocol >= WORKSPACES_FROM);
  const create = async () => {
    if (busy || !dev || !clean) return;
    setBusy(true);
    try {
      const t = await rpc<ThreadSummary>(dev, "channel.create", { name, agents, ...(leads && lead && agents.includes(lead) ? { lead } : {}), ...(rules !== DEFAULT_RULES && usable.some((d) => d.id === dev && d.protocol >= FLOW_FROM) ? { rules } : {}), ...(links.length ? { workspaces: cleanLinks(links) } : {}), ...(topic.trim() ? { topic: topic.trim() } : {}) });
      onClose(); onOpen({ dev, ws: t.ws, id: t.id });
    } catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return <Sheet title="New channel" onClose={onClose} scrollable>
    {!usable.length ? <Notice tone="warn">{dir.loading ? "Looking for your devices…" : "No device that knows channels is online. Update Doroko on one of them, then try again."}</Notice> :
      <form class="stack" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <Field label="Name" id="ch-name" hint={clean && clean !== name.trim() ? `#${clean}` : undefined}><input id="ch-name" ref={box} value={name} maxLength={80} placeholder="release-plans" autocomplete="off" onInput={(e) => setName(e.currentTarget.value)} /></Field>
        <Field label="What it is for (optional)" id="ch-topic"><input id="ch-topic" value={topic} maxLength={CHANNEL.topic} placeholder="Ship 1.0 by Friday" autocomplete="off" onInput={(e) => setTopic(e.currentTarget.value)} /></Field>
        {usable.length > 1 && <Field label="Kept on" id="ch-dev" hint="Agents on your other devices can join too."><Select id="ch-dev" value={dev} onChange={(v) => { setDev(v); setAgents([]); }} options={usable.map((d) => ({ value: d.id, label: d.name }))} /></Field>}
        {canLink ? <WorkspaceSection dir={dir} links={links} onChange={setLinks} pulls={usable.some((d) => d.id === dev && d.protocol >= PULLS_FROM)} /> : <Notice tone="warn">Update this device to link workspaces.</Notice>}
        {usable.some((d) => d.id === dev && d.protocol >= FLOW_FROM) && <Disclosure title="Reviews" meta="Optional">
          <ReviewRules rules={rules} onChange={setRules} members={[]} />
        </Disclosure>}
        {leads && invited.length > 0 && <LeadPick people={invited} value={agents.includes(lead) ? lead : ""} onChange={setLead} />}
        <PicksBar title="Invite agents" n={agents.length}><Button type="submit" primary disabled={busy || !clean || !!links.length && !canLink} title={clean ? undefined : "Give it a name first"}>{busy ? "One moment…" : "Create channel"}</Button></PicksBar>
        <AgentPicks dev={dev} picked={agents} onPick={(l) => setAgents(l.slice(0, CHANNEL.members))} />
      </form>}
  </Sheet>;
}

/** The topic of a channel, and more agents for it. They are taken out at the top of the chat, as everywhere. */
export function ChannelSheet({ dev, meta, onClose, onChanged }: { dev: string; meta: ThreadSummary; onClose: () => void; onChanged: () => void }) {
  const [topic, setTopic] = useState(meta.topic ?? ""), [agents, setAgents] = useState<string[]>([]), [busy, setBusy] = useState(false);
  const dir = useDirectory();
  const [edited, setLinks] = useState<ChannelWorkspace[]>();
  const links = edited ?? meta.channelWorkspaces ?? [];
  const linksChanged = !!edited && JSON.stringify(cleanLinks(links)) !== JSON.stringify(meta.channelWorkspaces ?? []);
  const [editedRules, setRules] = useState<Rules>();
  const rules = editedRules ?? meta.channelRules ?? DEFAULT_RULES;
  const rulesChanged = !!editedRules && JSON.stringify(editedRules) !== JSON.stringify(meta.channelRules);
  const changed = topic.trim() !== (meta.topic ?? "");
  const [chosenLead, setLead] = useState<string>(), lead = chosenLead ?? meta.lead ?? "", leadChanged = lead !== (meta.lead ?? ""), people = usePeople(dev, true);
  const canLead = [...(meta.participants ?? []), ...people.filter((p) => agents.includes(p.id))];
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try { await rpc(dev, "channel.set", { thread: meta.id, agents, ...(leadChanged ? { lead } : {}), ...(rulesChanged ? { rules } : {}), ...(linksChanged ? { workspaces: cleanLinks(links) } : {}), ...(changed ? { topic: topic.trim() } : {}) }); onChanged(); onClose(); }
    catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return <Sheet title={`#${meta.title}`} onClose={onClose} scrollable>
    <form class="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Field label="What it is for" id="ch-topic"><input id="ch-topic" value={topic} maxLength={CHANNEL.topic} autocomplete="off" onInput={(e) => setTopic(e.currentTarget.value)} /></Field>
      {meta.channelRules && <LeadPick people={canLead} value={lead} onChange={setLead} />}
      {meta.channelWorkspaces && <WorkspaceSection dir={dir} links={links} onChange={setLinks} pulls={dir.devices.some((d) => d.id === dev && d.protocol >= PULLS_FROM)} />}
      {meta.channelRules && <Disclosure title="Reviews" meta={rules.reviews || rules.owner ? "Required" : "Optional"}>
        <ReviewRules rules={rules} onChange={setRules} members={meta.participants ?? []} />
      </Disclosure>}
      <PicksBar title="Add agents" n={agents.length}><Button type="submit" primary disabled={busy || !changed && !linksChanged && !rulesChanged && !leadChanged && !agents.length}>{agents.length && !linksChanged && !rulesChanged && !leadChanged ? `Add ${agents.length} ${agents.length === 1 ? "agent" : "agents"}` : "Save"}</Button></PicksBar>
      <AgentPicks dev={dev} picked={agents} here={(meta.participants ?? []).map((p) => p.id)} onPick={(l) => setAgents(l.slice(0, CHANNEL.members))} />
    </form>
  </Sheet>;
}
