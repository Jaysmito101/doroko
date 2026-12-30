import { useEffect, useState } from "preact/hooks";
import type { Target } from "../../shared/calendar.ts";
import { api, rpc, savedDevices, useLoad } from "../api.ts";
import { type AgentChoice, type AgentInfo, AgentPicker } from "../chat/picker.tsx";
import { Disclosure, Field, Notice, Select } from "../ui.tsx";

export type Device = { id: string; name: string; online: boolean; protocol: number };
type Ws = { id: string; name: string };
export type Directory = {
  devices: Device[]; /** Until the list arrives, `devices` are those of last time, as offline. */ loading: boolean; /** Whether an online device has answered with its workspaces and agents (an empty answer counts). */ ready: (d: string) => boolean;
  ws: (dev: string) => Ws[]; agents: (dev: string) => AgentInfo[];
  /** Ask a device for its workspaces again. */ reload: (dev: string) => Promise<void>;
};
/** Its workspaces, without those still being cloned. */
const workspacesOf = async (dev: string) => (await rpc<(Ws & { state?: string })[]>(dev, "ws.list")).filter((w) => !w.state);
export const AGENT_NAME: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", opencode: "opencode", antigravity: "Antigravity" };
/** The calendar, queues and handovers need a daemon that can report back. */
const canPlan = (d: Device) => d.protocol >= 19;

/** The account's devices, with the workspaces and agents of those that are online. */
export function useDirectory(): Directory {
  const devices = useLoad(async () => { const r = await api<Device[]>("/api/devices"); if (!r.ok) throw new Error("failed to load devices"); return r.data; }, [], 0, (e) => e.t === "online");
  const [ws, setWs] = useState<Record<string, Ws[]>>({}), [agents, setAgents] = useState<Record<string, AgentInfo[]>>({});
  const [saved, setSaved] = useState<Device[]>([]);
  useEffect(() => { let alive = true; void savedDevices().then((l) => { if (alive) setSaved(l.map((d) => ({ ...d, protocol: d.protocol ?? 0 }))); }, () => {}); return () => { alive = false; }; }, []);
  const online = (devices.data ?? []).filter((d) => d.online).map((d) => d.id).join(",");
  useEffect(() => {
    let alive = true;
    for (const id of online.split(",").filter(Boolean)) {
      workspacesOf(id).then((l) => { if (alive) setWs((p) => ({ ...p, [id]: l })); }).catch(() => { if (alive) setWs((p) => ({ ...p, [id]: [] })); });
      rpc<AgentInfo[]>(id, "agents.detect").then((l) => { if (alive) setAgents((p) => ({ ...p, [id]: l.filter((a) => a.installed && a.sessions !== false) })); }).catch(() => { if (alive) setAgents((p) => ({ ...p, [id]: [] })); });
    }
    return () => { alive = false; };
  }, [online]);
  return { devices: devices.data ?? saved, loading: devices.loading && !devices.data, ready: (d) => d in ws && d in agents, ws: (d) => ws[d] ?? [], agents: (d) => agents[d] ?? [], reload: async (d) => { const l = await workspacesOf(d); setWs((p) => ({ ...p, [d]: l })); } };
}

export const workspaceName = (dir: Directory, t: Pick<Target, "dev" | "ws">) => dir.ws(t.dev).find((w) => w.id === t.ws)?.name;
/** "Codex · laptop · app" */
export const targetText = (dir: Directory, t: Target) =>
  [AGENT_NAME[t.agent] ?? t.agent, dir.devices.find((d) => d.id === t.dev)?.name ?? (dir.loading ? "" : "removed device"), workspaceName(dir, t)].filter(Boolean).join(" · ");

export type Place = { dev: string; ws: string; agent: string };
export const samePlace = (a: Place, b: Place) => a.dev === b.dev && a.ws === b.ws && a.agent === b.agent;

/** Fills in what is not chosen yet (device, workspace, agent) as the lists arrive. Call it where the picker may be folded away. */
export function usePlaceDefaults(dir: Directory, value: Place, onChange: (p: Place) => void, avoidAgent?: string) {
  const usable = dir.devices.filter(canPlan);
  useEffect(() => {
    const next = {
      dev: value.dev || (usable.find((d) => d.online) ?? usable[0])?.id || "",
      ws: value.ws || dir.ws(value.dev)[0]?.id || "",
      agent: value.agent || (dir.agents(value.dev).find((a) => a.id !== avoidAgent) ?? dir.agents(value.dev)[0])?.id || "",
    };
    if (!samePlace(next, value)) onChange(next);
  });
}

/** Device, workspace and agent, and (folded away) the model. Changing the device picks something valid on it. */
export function TargetPicker({ dir, value, onChange, choice, keepModel }: {
  dir: Directory; value: Place; onChange: (p: Place) => void; choice: AgentChoice;
  /** The model already chosen for this task, shown until another is picked. */
  keepModel?: string;
}) {
  const usable = dir.devices.filter(canPlan), dev = dir.devices.find((d) => d.id === value.dev);
  const ws = dir.ws(value.dev), agents = dir.agents(value.dev);
  if (!dir.loading && !usable.length) return <Notice tone="warn">Update the daemon on a device to plan work for its agents.</Notice>;
  // something chosen earlier that the lists do not show (its device is offline) stays selected
  const wsOptions = ws.map((w) => ({ value: w.id, label: w.name })), agentOptions = agents.map((a) => ({ value: a.id, label: a.name }));
  if (value.ws && !ws.some((w) => w.id === value.ws)) wsOptions.push({ value: value.ws, label: "Current workspace" });
  if (value.agent && !agents.some((a) => a.id === value.agent)) agentOptions.push({ value: value.agent, label: AGENT_NAME[value.agent] ?? value.agent });
  return (
    <>
      <div class="cal-target">
        <Field label="Device"><Select label="Device" value={value.dev} placeholder={dir.loading ? "Loading…" : "Choose…"} onChange={(d) => { if (d !== value.dev) onChange({ dev: d, ws: "", agent: "" }); }}
          options={dir.devices.map((d) => ({ value: d.id, label: d.name, hint: !canPlan(d) ? "needs an update" : d.online ? undefined : "offline", disabled: !canPlan(d) }))} /></Field>
        <Field label="Workspace"><Select label="Workspace" value={value.ws} placeholder={dev && !dev.online ? "Device offline" : "Choose…"} empty="No workspaces" onChange={(w) => onChange({ ...value, ws: w })} options={wsOptions} /></Field>
        <Field label="Agent"><Select label="Agent" value={value.agent} placeholder={dev && !dev.online ? "Device offline" : "Choose…"} empty="No agents found" onChange={(a) => onChange({ ...value, agent: a })} options={agentOptions} /></Field>
      </div>
      {agents.some((a) => a.enabled === false) && <Notice tone="warn">Agent sessions are off on this device. Turn them on there with <span class="mono">doroko agents on</span>.</Notice>}
      {dev?.online && value.agent && <Disclosure title="Model" meta={<span class="small">{choice.modelId ? choice.label : keepModel ?? "CLI default"}</span>}><AgentPicker choice={choice} installed={agents} lockAgent /></Disclosure>}
    </>
  );
}
