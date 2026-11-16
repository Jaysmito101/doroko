import { useEffect, useRef, useState } from "preact/hooks";
import { ago, rpc, toast, useLoad } from "./api.ts";
import { ErrorBox, Spinner } from "./ui.tsx";

type AgentInfo = { id: string; name: string; installed: boolean };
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
    <div>
      <div class="row">
        <span class="mute small">{info ? (info.running ? "running…" : `finished (exit ${info.exit})`) : "starting…"}</span>
        {info?.running && <button class="sm danger" onClick={stop}>Stop</button>}
      </div>
      <pre class="logs" ref={box}>{text || (info?.running ? "Waiting for output…" : "(no output)")}</pre>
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

  const installed = agents.data?.filter((a) => a.installed) ?? [];
  const sel = agent || installed[0]?.id || "";
  const mine = runs.data?.filter((r) => r.ws === wsId) ?? [];

  const start = async () => {
    setBusy(true);
    try {
      const r = await rpc<RunInfo>(devId, "agent.run", { ws: wsId, agent: sel, prompt });
      setOpen(r.id); setPrompt(""); runs.reload();
    } catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };

  if (agents.loading && !agents.data) return <Spinner />;
  if (agents.error) return <ErrorBox msg={agents.error} retry={agents.reload} />;
  if (!installed.length) return <p class="mute pad">No supported agent (Claude Code, Codex, opencode) was detected on this device.</p>;

  return (
    <div class="pad stack">
      <p class="mute small">
        Read-only sessions: the agent can read and explain code but cannot edit files or run commands.
        Must be enabled on the device itself (<code>agents.enabled</code> in policy.json).
      </p>
      <label for="ag">Agent</label>
      <select id="ag" value={sel} onChange={(e) => setAgent((e.target as HTMLSelectElement).value)}>
        {installed.map((a) => <option value={a.id} key={a.id}>{a.name}</option>)}
      </select>
      <label for="pr">Prompt</label>
      <textarea id="pr" rows={4} maxLength={8000} value={prompt} placeholder="e.g. Explain how authentication works in this repo"
        onInput={(e) => setPrompt((e.target as HTMLTextAreaElement).value)} />
      <button class="primary block" disabled={busy || !prompt.trim()} onClick={start}>Run (read-only)</button>

      {open && <Output devId={devId} runId={open} onDone={runs.reload} />}

      {mine.length > 0 && <>
        <strong>Recent runs</strong>
        <div class="list">
          {mine.map((r) => (
            <button class="row item" key={r.id} onClick={() => setOpen(r.id)}>
              <span class="grow clip">{r.prompt || r.agent}</span>
              <span class="mute small">{r.running ? "running" : ago(r.startedAt)}</span>
            </button>
          ))}
        </div>
      </>}
    </div>
  );
}
