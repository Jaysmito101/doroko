import { useEffect, useRef, useState } from "preact/hooks";
import { ago, rpc, toast, useLoad } from "./api.ts";
import { Icon } from "./icons.tsx";
import { Badge, Button, Empty, ErrorBox, Field, Item, List, Notice, Section, Spinner } from "./ui.tsx";
import type { AgentModelCatalog } from "../shared/agentusage.ts";

type AgentInfo = { id: string; name: string; installed: boolean; sessions?: boolean; note?: string };
type RunInfo = { id: string; agent: string; ws: string; startedAt: number; running: boolean; exit: number | null; prompt: string };
type Poll = RunInfo & { offset: number; text: string; truncated: boolean };

function Output({ devId, runId, onDone }: { devId: string; runId: string; onDone: () => void }) {
  const [text, setText] = useState("");
  const [info, setInfo] = useState<RunInfo | null>(null);
  const [err, setErr] = useState("");
  const off = useRef(0);
  const box = useRef<HTMLPreElement>(null);

  useEffect(() => {
    let dead = false, timer: ReturnType<typeof setTimeout>;
    setText(""); setInfo(null); setErr(""); off.current = 0;
    const tick = async () => {
      try {
        const p = await rpc<Poll>(devId, "agent.poll", { run: runId, from: off.current });
        if (dead) return;
        if (p.truncated) setText((t) => "[earlier output dropped]\n" + (off.current === 0 ? "" : t) + p.text); else setText((t) => t + p.text);
        off.current = p.offset;
        setInfo(p);
        if (p.running) timer = setTimeout(tick, 1500); else onDone();
      } catch (e) { if (!dead) setErr((e as Error).message); }
    };
    tick();
    return () => { dead = true; clearTimeout(timer); };
  }, [devId, runId]);

  useEffect(() => { const b = box.current; if (b) b.scrollTop = b.scrollHeight; }, [text]);

  const stop = async () => { try { await rpc(devId, "agent.stop", { run: runId }); } catch (e) { toast((e as Error).message, true); } };
  if (err) return <ErrorBox msg={err} />;
  return (
    <div class="stack tight">
      <div class="row">
        <Badge tone={info?.running ? "accent" : info?.exit === 0 ? "ok" : "neutral"}>
          {info ? (info.running ? "Running…" : `Finished (exit ${info.exit})`) : "Starting…"}
        </Badge>
        {info?.running && <Button sm danger icon="stop" onClick={stop}>Stop</Button>}
      </div>
      <pre class="logbox" ref={box}>{text || (info?.running ? "Waiting for output…" : "(no output)")}</pre>
    </div>
  );
}

export function AgentPanel({ devId, wsId }: { devId: string; wsId: string }) {
  const agents = useLoad(() => rpc<AgentInfo[]>(devId, "agents.detect"), [devId]);
  const runs = useLoad(() => rpc<RunInfo[]>(devId, "agent.list"), [devId], 5000);
  const [agent, setAgent] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState("");
  const [catalogs, setCatalogs] = useState<Record<string, AgentModelCatalog>>({});
  const [catalogErrors, setCatalogErrors] = useState<Record<string, string>>({});
  const [loadingCatalog, setLoadingCatalog] = useState("");
  const [selectedModels, setSelectedModels] = useState<Record<string, string>>({});
  const [selectedEfforts, setSelectedEfforts] = useState<Record<string, string>>({});

  const detected = agents.data?.filter((a) => a.installed) ?? [];
  const installed = detected.filter((a) => a.sessions !== false); // sessions only for agents that can be held read-only
  const detectedOnly = detected.filter((a) => a.sessions === false);
  const sel = agent || installed[0]?.id || "";
  const mine = runs.data?.filter((r) => r.ws === wsId) ?? [];
  const catalog = catalogs[sel];
  const requestedModel = selectedModels[sel];
  const modelId = !catalog ? "" : requestedModel === "" ? "" : requestedModel && catalog.models.some((item) => item.id === requestedModel)
    ? requestedModel : catalog.defaultModel && catalog.models.some((item) => item.id === catalog.defaultModel) ? catalog.defaultModel : "";
  const model = catalog?.models.find((item) => item.id === modelId);
  const effortKey = `${sel}:${modelId}`;
  const savedEffort = selectedEfforts[effortKey];
  const effort = model ? (savedEffort === undefined || (savedEffort !== "" && !model.efforts.some((item) => item.id === savedEffort))
    ? model.defaultEffort ?? "" : savedEffort) : "";

  const loadModels = async () => {
    setLoadingCatalog(sel);
    setCatalogErrors((previous) => ({ ...previous, [sel]: "" }));
    try {
      const result = await rpc<AgentModelCatalog>(devId, "agent.models", { agent: sel });
      setCatalogs((previous) => ({ ...previous, [sel]: result }));
      setSelectedModels((previous) => previous[sel] !== undefined ? previous : { ...previous, [sel]: result.defaultModel ?? "" });
    } catch (error) {
      const message = (error as Error).message;
      setCatalogErrors((previous) => ({ ...previous, [sel]: /invalid request|unknown method/i.test(message)
        ? "Update this device daemon to protocol 5 to load provider models."
        : message }));
    } finally { setLoadingCatalog(""); }
  };

  const start = async () => {
    setBusy(true);
    try {
      const mappedModel = effort && model?.modelIdsByEffort?.[effort];
      const options = model && modelId ? {
        model: mappedModel ?? modelId,
        ...(!mappedModel && effort ? { effort } : {}),
      } : {};
      const r = await rpc<RunInfo>(devId, "agent.run", { ws: wsId, agent: sel, prompt, ...options });
      setOpen(r.id); setPrompt(""); runs.reload();
    } catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };

  if (agents.loading && !agents.data) return <Spinner />;
  if (agents.error) return <ErrorBox msg={agents.error} retry={agents.reload} />;
  if (!installed.length) return (
    <div class="stack">
      <Empty icon="agent" title={detectedOnly.length ? "Agent sessions unavailable" : "No supported agent detected"}>
        {detectedOnly.length ? "The detected CLI needs a newer daemon before it can run sessions." : "Claude Code, Codex, opencode and Antigravity CLI were not found on this device."}
      </Empty>
      {detectedOnly.map((a) => <Notice key={a.id}>{a.name} is installed. {a.note}</Notice>)}
    </div>
  );

  return (
    <div class="stack loose">
      <Notice tone="accent">
        Read-only sessions: the agent can read and explain code but cannot edit files or run commands.
        Enable them on the device itself with <code>doroko agents on</code>.
      </Notice>
      {detectedOnly.map((a) => <Notice key={a.id}>{a.name} is installed on this device. {a.note}</Notice>)}
      <div class="stack">
        <Field label="Agent" id="ag">
          <select id="ag" value={sel} onChange={(e) => setAgent((e.target as HTMLSelectElement).value)}>
            {installed.map((a) => <option value={a.id} key={a.id}>{a.name}</option>)}
          </select>
        </Field>
        <Field label="Model" id="agent-model" hint="Load the models available to this CLI account. Leave the default selected to use its normal model.">
          <div class="row">
            <select id="agent-model" value={modelId} disabled={!catalog || !catalog.models.length}
              onChange={(e) => setSelectedModels((previous) => ({ ...previous, [sel]: (e.target as HTMLSelectElement).value }))}>
              <option value="">CLI default</option>
              {catalog?.models.map((item) => <option value={item.id} key={item.id}>{item.label}</option>)}
            </select>
            <Button sm disabled={loadingCatalog === sel} onClick={loadModels}>{loadingCatalog === sel ? "Loading…" : catalog ? "Refresh models" : "Load models"}</Button>
          </div>
        </Field>
        {model && model.efforts.length > 0 && <Field label={catalog?.effortLabel ?? "Effort"} id="agent-effort">
          <select id="agent-effort" value={effort} onChange={(e) => setSelectedEfforts((previous) => ({ ...previous, [effortKey]: (e.target as HTMLSelectElement).value }))}>
            <option value="">CLI default</option>
            {model.efforts.map((item) => <option value={item.id} key={item.id}>{item.label}</option>)}
          </select>
        </Field>}
        {catalog?.note && <p class="faint small">{catalog.note}</p>}
        {catalogErrors[sel] && <Notice tone="warn">{catalogErrors[sel]}</Notice>}
        <Field label="Prompt" id="pr">
          <textarea id="pr" rows={4} maxLength={8000} value={prompt} placeholder="e.g. Explain how authentication works in this repo"
            onInput={(e) => setPrompt((e.target as HTMLTextAreaElement).value)} />
        </Field>
        <Button primary block icon="play" disabled={busy || !prompt.trim()} onClick={start}>Run (read-only)</Button>
      </div>

      {open && <Output devId={devId} runId={open} onDone={runs.reload} />}

      {mine.length > 0 && (
        <Section title="Recent runs">
          <List>
            {mine.map((r) => (
              <Item key={r.id} selected={open === r.id} onClick={() => setOpen(r.id)}>
                <span class="item-lead truncate"><Icon name="agent" size={16} /><span class="truncate">{r.prompt || r.agent}</span></span>
                <span class="item-end">{r.running ? "running" : ago(r.startedAt)}</span>
              </Item>
            ))}
          </List>
        </Section>
      )}
    </div>
  );
}
