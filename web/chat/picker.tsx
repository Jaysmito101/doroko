import { useState } from "preact/hooks";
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

  const sel = fixedAgent || agent || installed[0]?.id || "";
  const catalog = catalogs[sel];
  const requested = models[sel];
  const modelId = !catalog ? "" : requested === "" ? "" : requested && catalog.models.some((m) => m.id === requested)
    ? requested : catalog.defaultModel && catalog.models.some((m) => m.id === catalog.defaultModel) ? catalog.defaultModel : "";
  const model = catalog?.models.find((m) => m.id === modelId);
  const effortKey = `${sel}:${modelId}`;
  const saved = efforts[effortKey];
  const effort = model ? (saved === undefined || (saved !== "" && !model.efforts.some((e) => e.id === saved)) ? model.defaultEffort ?? "" : saved) : "";

  const load = async () => {
    setLoading(sel); setErrors((p) => ({ ...p, [sel]: "" }));
    try {
      const r = await rpc<AgentModelCatalog>(devId, "agent.models", { agent: sel });
      setCatalogs((p) => ({ ...p, [sel]: r }));
      setModels((p) => (p[sel] !== undefined ? p : { ...p, [sel]: r.defaultModel ?? "" }));
    } catch (e) {
      const m = (e as Error).message;
      setErrors((p) => ({ ...p, [sel]: /invalid request|unknown method/i.test(m) ? "Update this device's daemon to load provider models." : m }));
    } finally { setLoading(""); }
  };

  /** What to send with a message: only set when a model was actually chosen. */
  const mapped = effort && model?.modelIdsByEffort?.[effort];
  const options: { model?: string; effort?: string } = model && modelId ? { model: mapped || modelId, ...(!mapped && effort ? { effort } : {}) } : {};
  const label = model?.label ?? (modelId || "default model");
  return { sel, setAgent, catalog, modelId, model, effort, setModel: (v: string) => setModels((p) => ({ ...p, [sel]: v })), setEffort: (v: string) => setEfforts((p) => ({ ...p, [effortKey]: v })), load, loading: loading === sel, error: errors[sel] ?? "", options, label };
}
export type AgentChoice = ReturnType<typeof useAgentChoice>;

export function AgentPicker({ choice, installed, lockAgent }: { choice: AgentChoice; installed: AgentInfo[]; lockAgent?: boolean }) {
  const c = choice;
  return (
    <div class="stack">
      {!lockAgent && <Field label="Agent" id="ag">
        <Select id="ag" value={c.sel} onChange={c.setAgent} options={installed.map((a) => ({ value: a.id, label: a.name }))} />
      </Field>}
      <Field label="Model" id="agent-model" hint="Load the models this CLI account can use. Leave it on the default to use the CLI's normal model.">
        <div class="row">
          <Select id="agent-model" value={c.modelId} disabled={!c.catalog || !c.catalog.models.length} search searchPlaceholder="Search models" placeholder="CLI default"
            options={[{ value: "", label: "CLI default" }, ...(c.catalog?.models.map((m) => ({ value: m.id, label: m.label, hint: m.id !== m.label ? m.id : undefined })) ?? [])]} onChange={c.setModel} />
          <Button sm disabled={c.loading} onClick={c.load}>{c.loading ? "Loading…" : c.catalog ? "Refresh" : "Load models"}</Button>
        </div>
      </Field>
      {c.model && c.model.efforts.length > 0 && <Field label={c.catalog?.effortLabel ?? "Effort"} id="agent-effort">
        <Select id="agent-effort" value={c.effort} onChange={c.setEffort} options={[{ value: "", label: "CLI default" }, ...c.model.efforts.map((e) => ({ value: e.id, label: e.label }))]} />
      </Field>}
      {c.catalog?.note && <p class="faint small">{c.catalog.note}</p>}
      {c.error && <Notice tone="warn">{c.error}</Notice>}
    </div>
  );
}
