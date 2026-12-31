import type { AgentUsage } from "../shared/agentusage.ts";
import { UsageWindows } from "./agentusage.tsx";
import { byAccount, type UsageGroup, useAgentUsage } from "./agentusagekept.ts";
import { ago, api, useLoad } from "./api.ts";
import type { Device } from "./devices.tsx";
import { usePageTitle } from "./prefs.ts";
import { href } from "./router.ts";
import { UsageOverTime } from "./usagehistory.tsx";
import { AgentMark } from "./chat/threadlist.tsx";
import { Badge, Button, Empty, ErrorBox, Header, Spinner } from "./ui.tsx";

const short = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const money = (n: number) => n.toLocaleString(undefined, { style: "currency", currency: "USD" });
const words = (r = 0, i = 0, o = 0, c = 0) => [`${short.format(r)} requests`, `${short.format(i + o)} tokens`, c >= 0.005 && money(c)].filter(Boolean).join(" · ");
/** What was used, for a CLI that has no limits to show: the models used most. All of them are on the device's page. */
const SHOWN = 3;
const Used = ({ models }: { models: NonNullable<AgentUsage["models"]> }) => <div class="usage-used">{[...models].sort((a, b) => (b.requests ?? 0) - (a.requests ?? 0)).slice(0, SHOWN).map((m) =>
  <div key={m.name}><span class="truncate" title={m.name}>{m.name.replace(/^.*\//, "")}</span><span class="faint">{words(m.requests, m.inputTokens, m.outputTokens, m.costUsd)}</span></div>)}</div>;
/** The line at the foot of a card. */
function footOf(u: AgentUsage): string {
  if (u.failed) return `Last check failed: ${u.failed.why}`;
  if (!u.models?.length) return u.kind === "error" ? "" : u.note?.replace(/^Activity · /, "") ?? "";
  const sum = (k: "requests" | "inputTokens" | "outputTokens" | "costUsd") => u.models!.reduce((n, m) => n + (m[k] ?? 0), 0), more = u.models.length - SHOWN;
  return `Last 7d · ${words(sum("requests"), sum("inputTokens"), sum("outputTokens"), sum("costUsd"))}${more > 0 ? ` · ${more} more model${more > 1 ? "s" : ""}` : ""}`;
}
/** An agent that was simply not used says so in words of its own; that is no failure. */
const idle = (u: AgentUsage) => u.kind === "error" && /no model breakdown/i.test(u.summary);

/** Every coding agent's limits and account, on all devices at once. */
export function UsagePage() {
  usePageTitle("Usage");
  const devices = useLoad(async () => {
    const r = await api<Device[]>("/api/devices");
    if (!r.ok) throw new Error("failed to load devices");
    return r.data;
  }, [], 15_000, (e) => e.t === "online");
  const devs = devices.data ?? [], all = useAgentUsage(devs.map((d) => ({ id: d.id, online: d.online && (d.protocol ?? 1) >= 4 })));
  const groups = byAccount(devs.map((d) => ({ id: d.id, list: all.of(d.id).list }))), dev = (id: string) => devs.find((d) => d.id === id)!;
  const failed = devs.filter((d) => d.online && all.of(d.id).error), unread = devs.filter((d) => !all.of(d.id).list && !all.of(d.id).error);
  const row = ({ usage: u, on }: UsageGroup) => {
    const foot = footOf(u);
    return <section key={u.id + on.map((o) => o.dev).join()} class={"card usage-one" + (u.kind === "error" ? " off" : "")} aria-label={u.name}>
      <div class="usage-top"><AgentMark agent={u.id} name={u.name} />
        <div class="usage-names"><div><h2 class="truncate">{u.name}</h2>{u.account?.plan && <Badge tone="accent">{u.account.plan}</Badge>}</div><span class="faint truncate">{u.account?.name ?? u.account?.method ?? "No account reported"}</span></div>
        <div class="usage-where"><span class="truncate">{on.map((o, i) => <>{i > 0 && ", "}<a key={o.dev} href={href(["d", o.dev])} class={dev(o.dev).online ? "" : "faint"}>{dev(o.dev).name}</a></>)}</span><span class="faint">{ago(u.checkedAt)}</span></div></div>
      <div class="usage-body"><UsageWindows usage={u} />
        {!!u.models?.length && <Used models={u.models} />}
        {idle(u) ? <p>Not used in the last 7 days</p> : !u.windows.length && !u.models?.length && <p>{u.summary}</p>}</div>
      {foot && <p class="usage-foot" title={foot}>{foot}</p>}
    </section>;
  };
  return <>
    <Header title="Usage"><Button sm icon="refresh" disabled={all.busy || !devs.some((d) => d.online)} onClick={() => void all.refresh()}>{all.busy ? "Checking…" : "Refresh all"}</Button></Header>
    <div class="page page-left">
      {devices.error && <ErrorBox msg={devices.error} retry={devices.reload} />}
      {failed.map((d) => <ErrorBox key={d.id} msg={`${d.name}: ${all.of(d.id).error}`} />)}
      {!groups.length && (devices.loading || all.busy ? <Spinner /> : <Empty icon="gauge" title="Nothing to show yet">Usage appears here once a device with a coding agent is online.</Empty>)}
      {groups.length > 0 && <div class="usage-grid">{groups.map(row)}</div>}
      <UsageOverTime devs={devs} />
      {!!groups.length && unread.length > 0 && <p class="faint small">{all.busy ? "Still asking" : "Not heard from yet"}: {unread.map((d) => d.name).join(", ")}</p>}
    </div>
  </>;
}
