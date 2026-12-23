import { CONNECTORS, findBinary } from "./agents.ts";
import { getCodexModels, MODEL_OUTPUT_CAP, runCli } from "./agentusage.ts";
import type { AgentModelCatalog, AgentModelEffort, AgentModelOption } from "../shared/agentusage.ts";

const EFFORT_LABELS: Record<string, string> = {
  none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Maximum",
};
const effort = (id: string): AgentModelEffort => ({ id, label: EFFORT_LABELS[id.toLowerCase()] ?? id.replace(/[_-]/g, " ") });
const catalog = (agent: string, models: AgentModelOption[], effortLabel: string, note?: string, defaultModel?: string): AgentModelCatalog => ({
  agent, checkedAt: Date.now(), models, effortLabel,
  ...(defaultModel ? { defaultModel } : {}), ...(note ? { note } : {}),
});
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const clean = (value: string) => value.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 180);

function uniqueModels(models: AgentModelOption[]) {
  const seen = new Set<string>();
  return models.filter((model) => {
    if (!model.id || seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  }).slice(0, 1000);
}

function claudeCatalog(text: string) {
  const models: AgentModelOption[] = [];
  const add = (id: string, label: string) => {
    if (models.some((model) => model.id.toLowerCase() === id.toLowerCase())) return;
    models.push({ id, label, efforts: ["low", "medium", "high", "xhigh", "max"].map(effort) });
  };
  for (const line of text.split(/\r?\n/).slice(0, 300)) {
    const ids = line.match(/\bclaude-[A-Za-z0-9._\-[\]]+\b/gi) ?? [];
    for (const id of ids) add(id, clean(line.replace(id, "").replace(/[|•·:–-]+/g, " ")) || id);
  }

  const available = text.match(/\bAvailable:\s*([^\r\n]+)/i)?.[1] ?? "";
  const aliasLabels: Record<string, string> = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", fable: "Fable", best: "Best available", opusplan: "Opus Plan", default: "CLI default" };
  for (const part of available.split(/,|\s+or\s+/i)) {
    const token = part.trim().replace(/[.;]+$/, "").toLowerCase();
    const match = token.match(/^([a-z][a-z0-9-]*)(\[1m\])?$/);
    if (!match || !aliasLabels[match[1]!]) continue;
    const id = `${match[1]}${match[2] ?? ""}`;
    add(id, `${aliasLabels[match[1]!]}${match[2] ? " (1M context)" : ""}`);
  }

  const current = text.match(/\bCurrent model:\s*`?([^`\r\n]+)`?/i)?.[1]?.trim() ?? "";
  const currentId = current.match(/\bclaude-[A-Za-z0-9._\-[\]]+\b/i)?.[0];
  const currentAlias = current.toLowerCase().match(/\b(opusplan|sonnet|opus|haiku|fable|best)\b/)?.[1];
  const defaultModel = models.find((model) => model.id.toLowerCase() === currentId?.toLowerCase())?.id
    ?? models.find((model) => model.id.toLowerCase() === currentAlias)?.id;
  return { models: uniqueModels(models), defaultModel };
}

function opencodeEfforts(value: unknown): AgentModelEffort[] {
  const listed = isRecord(value) ? Object.keys(value) : Array.isArray(value) ? value.flatMap((item) =>
    typeof item === "string" ? [item] : isRecord(item) && typeof item.id === "string" ? [item.id] : []) : [];
  return [...new Set(listed.map((item) => item.toLowerCase()).filter((item) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(item)))].map(effort);
}

function parseOpenCodeModels(text: string) {
  const models: AgentModelOption[] = [];
  let id = "";
  let metadataLines: string[] = [];
  const flush = () => {
    if (!id || id.toLowerCase() === "provider/model") return;
    let metadata: unknown = null;
    if (metadataLines.length) { try { metadata = JSON.parse(metadataLines.join("\n")) as unknown; } catch {} }
    const name = isRecord(metadata) && typeof metadata.name === "string" ? clean(metadata.name) : "";
    const variants = isRecord(metadata) ? metadata.variants : undefined;
    models.push({ id, label: name ? `${name} · ${id}` : id, efforts: opencodeEfforts(variants) });
  };
  for (const line of text.split(/\r?\n/).slice(0, 50_000)) {
    const match = line.match(/^([A-Za-z0-9._+-]+\/[A-Za-z0-9._/+:-]+)$/);
    if (match) {
      flush(); id = match[1]!; metadataLines = [];
    } else if (id) metadataLines.push(line);
  }
  flush();
  return uniqueModels(models);
}

function antigravityCatalog(text: string) {
  const rows: { id: string; label: string }[] = [];
  for (const line of text.split(/\r?\n/).slice(0, 1000)) {
    const match = line.match(/^\s*([A-Za-z0-9][A-Za-z0-9._/-]+)\s{2,}(.+?)\s*$/);
    if (match) rows.push({ id: match[1]!, label: clean(match[2]!) });
  }

  const grouped = new Map<string, AgentModelOption>();
  for (const row of rows) {
    if (/^(?:id|model|model-id|model-slug)$/i.test(row.id)) continue;
    const suffix = row.id.match(/-(low|medium|high|xhigh|max)$/i)?.[1]?.toLowerCase();
    const baseId = suffix ? row.id.slice(0, -(suffix.length + 1)) : row.id;
    const baseLabel = suffix
      ? row.label.replace(new RegExp(`\\s*[([]?\\s*${suffix}\\s*[)\\]]?\\s*$`, "i"), "").trim() || row.label
      : row.label;
    const current = grouped.get(baseId) ?? { id: baseId, label: baseLabel, efforts: [], modelIdsByEffort: {} };
    if (suffix) {
      if (!current.efforts.some((item) => item.id === suffix)) current.efforts.push(effort(suffix));
      current.modelIdsByEffort![suffix] = row.id;
    }
    grouped.set(baseId, current);
  }
  const models = [...grouped.values()].map((model) => {
    if (model.modelIdsByEffort && Object.keys(model.modelIdsByEffort).length) {
      model.efforts.sort((a, b) => ["low", "medium", "high", "xhigh", "max"].indexOf(a.id) - ["low", "medium", "high", "xhigh", "max"].indexOf(b.id));
      model.defaultEffort = model.efforts.some((item) => item.id === "medium") ? "medium" : model.efforts[0]?.id;
    } else delete model.modelIdsByEffort;
    return model;
  });
  return uniqueModels(models);
}

async function readCodex(bin: string) {
  const rows = await getCodexModels(bin);
  let defaultModel: string | undefined;
  const models: AgentModelOption[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = typeof row.model === "string" ? row.model : typeof row.id === "string" ? row.id : "";
    if (!id) continue;
    const efforts = Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts.flatMap((item) => {
      if (typeof item === "string") return [effort(item)];
      return isRecord(item) && typeof item.reasoningEffort === "string" ? [effort(item.reasoningEffort)] : [];
    }) : [];
    const name = typeof row.displayName === "string" ? clean(row.displayName) : id;
    const description = typeof row.description === "string" ? clean(row.description) : undefined;
    models.push({ id, label: name, efforts, ...(description ? { description } : {}), ...(typeof row.defaultReasoningEffort === "string" ? { defaultEffort: row.defaultReasoningEffort } : {}) });
    if (row.isDefault === true) defaultModel ??= id;
  }
  return { models: uniqueModels(models), defaultModel };
}

async function readOne(agent: string, bin: string): Promise<AgentModelCatalog> {
  if (agent === "claude-code") {
    const raw = await runCli(bin, ["-p", "/model", "--output-format", "json"]);
    const parsed = JSON.parse(raw) as unknown;
    const report = isRecord(parsed) ? (typeof parsed.response === "string" ? parsed.response : typeof parsed.result === "string" ? parsed.result : "") : raw;
    const result = claudeCatalog(report);
    return catalog(agent, result.models, "Thinking level", result.models.length ? undefined : "The CLI did not return model IDs; the CLI default remains available.", result.defaultModel);
  }
  if (agent === "codex") {
    const result = await readCodex(bin);
    return catalog(agent, result.models, "Reasoning effort", result.models.length ? undefined : "Codex returned an empty model catalog.", result.defaultModel);
  }
  if (agent === "opencode") {
    let output = "";
    try { output = await runCli(bin, ["models", "--verbose"], MODEL_OUTPUT_CAP); }
    catch { output = await runCli(bin, ["models"]); }
    let models = parseOpenCodeModels(output);
    if (!models.length) models = parseOpenCodeModels(await runCli(bin, ["models"]));
    return catalog(agent, models, "Variant", models.length ? undefined : "OpenCode returned no configured models.");
  }
  if (agent === "antigravity") {
    const models = antigravityCatalog(await runCli(bin, ["models"]));
    return catalog(agent, models, "Reasoning effort", models.length ? undefined : "Sign in through Antigravity CLI to load available models.");
  }
  return catalog(agent, [], "Effort", "No model reader is configured for this CLI.");
}

const reading = new Map<string, Promise<AgentModelCatalog>>();
/** An agent's models, as its CLI lists them. Asked again while it is still answering (another tab, another picker): the same answer. */
export function getAgentModels(agent: string): Promise<AgentModelCatalog> {
  const now = reading.get(agent);
  if (now) return now;
  const p = readModels(agent).finally(() => reading.delete(agent));
  reading.set(agent, p);
  return p;
}
async function readModels(agent: string): Promise<AgentModelCatalog> {
  const connector = CONNECTORS.find((item) => item.id === agent);
  if (!connector) throw new Error("unknown agent");
  const bin = findBinary(connector);
  if (!bin) return catalog(agent, [], "Effort", "CLI not found.");
  try { return await readOne(agent, bin); }
  catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 180) : "Could not read the CLI model catalog.";
    return catalog(agent, [], "Effort", detail);
  }
}
