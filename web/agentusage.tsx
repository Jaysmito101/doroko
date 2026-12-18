import { useEffect, useState } from "preact/hooks";
import type { AgentUsage } from "../shared/agentusage.ts";
import { ago, rpc } from "./api.ts";
import { Badge, Button, ErrorBox, Sheet } from "./ui.tsx";

export function UsageDetails({ usage, loading }: { usage?: AgentUsage; loading: boolean }) {
  if (!usage && loading) return <p class="faint small" role="status">Reading CLI usage…</p>;
  if (!usage) return <p class="faint small">Usage has not been loaded.</p>;
  const tone = usage.kind === "error" ? "warn" : usage.kind === "quota" ? "accent" : usage.kind === "usage" ? "ok" : "neutral";
  const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
  const usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 });
  return (
    <div class="usage-panel">
      <div class="usage-heading"><Badge tone={tone}>{usage.summary}</Badge><span class="faint xs">Updated {ago(usage.checkedAt)}</span></div>
      {usage.windows.length > 0 && <div class="usage-windows">
        {usage.windows.map((w) => {
          const left = Math.max(0, 100 - w.usedPercent);
          const reset = w.resetText || (w.resetsAt !== undefined ? new Date(w.resetsAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");
          const level = w.usedPercent >= 90 ? "usage-meter-high" : w.usedPercent >= 70 ? "usage-meter-mid" : "";
          return (
            <article class={`usage-card ${level}`} key={`${w.label}:${w.usedPercent}`}>
              <div class="usage-card-heading"><span class="usage-label">{w.label}</span><span class="usage-number"><b>{w.usedPercent}%</b><span>{left}% left</span></span></div>
              <progress class="usage-meter" max={100} value={w.usedPercent} aria-label={`${w.label} quota used`} />
              {reset && <span class="usage-reset">Resets {reset}</span>}
            </article>
          );
        })}
      </div>}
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
  const [usage, setUsage] = useState<AgentUsage>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = async (refresh: boolean) => {
    setLoading(true);
    setError("");
    try {
      const entries = await rpc<AgentUsage[]>(devId, "agents.usage", { agent, refresh });
      const entry = entries.find((item) => item.id === agent);
      if (!entry) throw new Error("Usage is unavailable for this agent.");
      setUsage(entry);
    } catch (e) {
      const message = (e as Error).message;
      setError(/invalid request|unknown method/i.test(message) ? "Update this device's daemon to check usage." : message);
    } finally { setLoading(false); }
  };
  useEffect(() => { void load(false); }, []);

  return (
    <Sheet title="Usage limits" onClose={onClose}>
      <div class="row">
        <b>{name}</b>
        <Button sm icon="refresh" disabled={loading} onClick={() => void load(true)}>{loading && usage ? "Checking usage…" : "Refresh usage"}</Button>
      </div>
      {error && <ErrorBox msg={error} />}
      {(usage || !error) && <UsageDetails usage={usage} loading={loading} />}
    </Sheet>
  );
}
