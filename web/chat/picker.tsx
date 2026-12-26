import { useEffect, useState } from "preact/hooks";
import type { AgentModelCatalog } from "../../shared/agentusage.ts";
import { rpc } from "../api.ts";
import { Button, Field, Notice, Select } from "../ui.tsx";

export type AgentInfo = { id: string; name: string; installed: boolean; sessions?: boolean; images?: boolean; enabled?: boolean; note?: string };

/**
 * Which agent, which model, which effort. Model lists come from the agent's own CLI on the device, on demand, so this keeps the
 * loaded catalogs and the person's choices per agent. Used by every place that starts an agent run.
 */
export function useAgentChoice(devId: string, installed: AgentInfo[], fixedAgent?: string) {
  const [agent, setAgent] = useState("");
  const [catalogs, setCatalogs] = useState<Record<string, AgentModelCatalog>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState("");
  const [models, setModels] = useState<Record<string, string>>({});
  const [efforts, setEfforts] = useState<Record<string, string>>({});

  const selected = installed.some((item) => item.id === agent) ? agent : "";
  const sel = fixedAgent || selected || installed[0]?.id || "";
  const scope = `${devId}:${sel}`;
  const catalog = catalogs[scope];
  const requested = models[scope];
  const modelId = !catalog ? "" : requested === "" ? "" : requested && catalog.models.some((m) => m.id === requested)
    ? requested : catalog.defaultModel && catalog.models.some((m) => m.id === catalog.defaultModel) ? catalog.defaultModel : "";
  const model = catalog?.models.find((m) => m.id === modelId);
  const effortKey = `${scope}:${modelId}`;
  const saved = efforts[effortKey];
  const effort = model ? (saved === undefined || (saved !== "" && !model.efforts.some((e) => e.id === saved)) ? model.defaultEffort ?? "" : saved) : "";

  const load = async () => {
    setLoading(scope); setErrors((p) => ({ ...p, [scope]: "" }));
    try {
      const r = await rpc<AgentModelCatalog>(devId, "agent.models", { agent: sel });
      setCatalogs((p) => ({ ...p, [scope]: r }));
      setModels((p) => (p[scope] !== undefined ? p : { ...p, [scope]: r.defaultModel ?? "" }));
    } catch (e) {
      const m = (e as Error).message;
      setErrors((p) => ({ ...p, [scope]: /invalid request|unknown method/i.test(m) ? "Update this device's daemon to load provider models." : m }));
    } finally { setLoading((p) => p === scope ? "" : p); }
  };

  /** What to send with a message: only set when a model was actually chosen. */
  const mapped = effort && model?.modelIdsByEffort?.[effort];
  const options: { model?: string; effort?: string } = model && modelId ? { model: mapped || modelId, ...(!mapped && effort ? { effort } : {}) } : {};
  const label = model?.label ?? (modelId || "default model");
  return { sel, scope, setAgent, catalog, modelId, model, effort, setModel: (v: string) => setModels((p) => ({ ...p, [scope]: v })), setEffort: (v: string) => setEfforts((p) => ({ ...p, [effortKey]: v })), load, loading: loading === scope, error: errors[scope] ?? "", options, label };
}
export type AgentChoice = ReturnType<typeof useAgentChoice>;

export function AgentPicker({ choice, installed, lockAgent, noEffort }: { choice: AgentChoice; installed: AgentInfo[]; lockAgent?: boolean; noEffort?: boolean }) {
  const c = choice;
  useEffect(() => {
    if (!c.sel || c.catalog || c.loading) return;
    void c.load();
  }, [c.scope]);

  return (
    <div class="stack">
      {!lockAgent && <Field label="Agent" id="ag">
        <Select id="ag" value={c.sel} onChange={c.setAgent} options={installed.map((a) => ({ value: a.id, label: a.name }))} />
      </Field>}
      <Field label="Model" id="agent-model" hint="Models load automatically. Leave this on the default to use the CLI's normal model.">
        <div class="row">
          <Select id="agent-model" value={c.modelId} disabled={!c.catalog || !c.catalog.models.length} search searchPlaceholder="Search models" placeholder="CLI default"
            options={[{ value: "", label: "CLI default" }, ...(c.catalog?.models.map((m) => ({ value: m.id, label: m.label, hint: m.id !== m.label ? m.id : undefined })) ?? [])]} onChange={c.setModel} />
          <Button sm disabled={c.loading} onClick={c.load}>{c.loading ? "Loading…" : c.catalog ? "Refresh" : c.error ? "Try again" : "Load models"}</Button>
        </div>
      </Field>
      {!noEffort && c.model && c.model.efforts.length > 0 && <Field label={c.catalog?.effortLabel ?? "Effort"} id="agent-effort">
        <Select id="agent-effort" value={c.effort} onChange={c.setEffort} options={[{ value: "", label: "CLI default" }, ...c.model.efforts.map((e) => ({ value: e.id, label: e.label }))]} />
      </Field>}
      {c.catalog?.note && <p class="faint small">{c.catalog.note}</p>}
      {c.error && <Notice tone="warn">{c.error}</Notice>}
    </div>
  );
}
