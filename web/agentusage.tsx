import type { AgentUsage, AgentUsageWindow } from "../shared/agentusage.ts";
import { useAgentUsage } from "./agentusagekept.ts";
import { ago } from "./api.ts";
import { Badge, Button, ErrorBox, Sheet } from "./ui.tsx";

/** "in 2h 10m", or the day when it is further away. */
export function resetIn(at: number, now = Date.now()): string {
  const min = Math.max(1, Math.round((at - now) / 60_000));
  if (min < 60) return `in ${min}m`;
  if (min < 24 * 60) return `in ${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ""}`;
  return new Date(at).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}
/** A window that began anew since it was read says nothing about now. */
export const startedAnew = (w: AgentUsageWindow, checkedAt: number, now = Date.now()) => w.resetsAt !== undefined && w.resetsAt <= now && checkedAt < w.resetsAt;

export function AccountLine({ account }: { account: NonNullable<AgentUsage["account"]> }) {
  return <div class="usage-account">{account.plan && <Badge tone="accent">{account.plan}</Badge>}{account.name && <span class="truncate" title={account.name}>{account.name}</span>}{account.method && <span class="faint">{account.method}</span>}</div>;
}

export function UsageWindows({ usage }: { usage: AgentUsage }) {
  if (!usage.windows.length) return null;
  return <div class="usage-windows">{usage.windows.map((w) => {
    const anew = startedAnew(w, usage.checkedAt), used = anew ? 0 : w.usedPercent;
    return <article class={`usage-card ${used >= 90 ? "usage-meter-high" : used >= 70 ? "usage-meter-mid" : ""}`} key={w.label}>
      <div class="usage-card-heading"><span class="usage-label">{w.label}</span><span class="usage-number">{anew ? <span>started anew</span> : <><b>{used}%</b><span>{Math.max(0, 100 - used)}% left</span></>}</span></div>
      <progress class="usage-meter" max={100} value={used} aria-label={`${w.label} quota used`} />
      {anew ? <span class="usage-reset">Reset {ago(w.resetsAt!)}, not read since</span>
        : w.resetsAt !== undefined ? <span class="usage-reset" title={new Date(w.resetsAt).toLocaleString()}>Resets {resetIn(w.resetsAt)}</span>
        : w.resetText && <span class="usage-reset">Resets {w.resetText}</span>}
    </article>;
  })}</div>;
}

export function UsageDetails({ usage, loading }: { usage?: AgentUsage; loading: boolean }) {
  if (!usage && loading) return <p class="faint small" role="status">Reading CLI usage…</p>;
  if (!usage) return <p class="faint small">Usage has not been loaded.</p>;
  const tone = usage.kind === "quota" ? "accent" : usage.kind === "usage" ? "ok" : "neutral";
  const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
  const usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 });
  return (
    <div class="usage-panel">
      <div class="usage-heading">{usage.kind === "error" ? <span class="usage-account">Could not check</span> : usage.kind === "quota" && usage.account ? <AccountLine account={usage.account} /> : <Badge tone={tone}>{usage.summary}</Badge>}<span class="faint xs">Updated {ago(usage.checkedAt)}</span></div>
      {usage.kind === "error" ? <p class="usage-note">{usage.summary}</p> : usage.kind !== "quota" && usage.account && <AccountLine account={usage.account} />}
      {usage.failed && <p class="usage-note">The last check, {ago(usage.failed.at)}, did not work: {usage.failed.why}</p>}
      <UsageWindows usage={usage} />
      {!!usage.models?.length && <div class="usage-models">
        {usage.models.map((model) => (
          <article class="usage-model" key={model.name}>
            <b class="usage-model-name">{model.name}</b>
            <div class="usage-model-stats">
              {model.requests !== undefined && <span>{compact.format(model.requests)} requests</span>}
              {model.inputTokens !== undefined && <span>{compact.format(model.inputTokens)} input</span>}
              {model.outputTokens !== undefined && <span>{compact.format(model.outputTokens)} output</span>}
              {model.totalTokens !== undefined && <span>{compact.format(model.totalTokens)} tokens</span>}
              {model.costUsd !== undefined && <span>{usd.format(model.costUsd)}</span>}
            </div>
          </article>
        ))}
      </div>}
      {usage.note && <p class="usage-note">{usage.note}</p>}
    </div>
  );
}

export function UsageSheet({ devId, agent, name, onClose }: { devId: string; agent: string; name: string; onClose: () => void }) {
  const all = useAgentUsage([{ id: devId, online: true }]), { list, busy: loading, error } = all.of(devId), usage = list?.find((u) => u.id === agent);
  return (
    <Sheet title="Usage limits" onClose={onClose}>
      <div class="row">
        <b>{name}</b>
        <Button sm icon="refresh" disabled={loading} onClick={() => void all.refresh()}>{loading && usage ? "Checking usage…" : "Refresh usage"}</Button>
      </div>
      {error && <ErrorBox msg={error} />}
      {(usage || !error) && <UsageDetails usage={usage} loading={loading} />}
    </Sheet>
  );
}
