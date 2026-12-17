import { useState } from "preact/hooks";
import type { CustomToolView } from "../../shared/bridge.ts";
import { rpc, toast } from "../api.ts";
import { Badge, Button, Field, Select, Sheet } from "../ui.tsx";
import type { Ws } from "./common.ts";

export function ToolTest({ devId, ws, tool, onClose }: { devId: string; ws: Ws[]; tool: CustomToolView; onClose: () => void }) {
  const [wsId, setWs] = useState(tool.ws ?? ws[0]?.id ?? "");
  const [input, setInput] = useState(() => JSON.stringify(Object.fromEntries(tool.params.map((p) => [p.name, p.type === "number" ? 0 : p.type === "boolean" ? false : ""])), null, 2));
  const [out, setOut] = useState<{ ok: boolean; output: string; exit?: number; status?: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    let parsed: unknown;
    try { parsed = JSON.parse(input || "{}"); } catch { toast("The input is not valid JSON", true); return; }
    setBusy(true); setOut(null);
    try { setOut(await rpc(devId, "tools.run", { ws: wsId, id: tool.id, input: parsed })); } catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  return (
    <Sheet title={`Test ${tool.name}`} large scrollable onClose={onClose}>
      <div class="stack">
        <p class="faint xs">This really runs it on the device{tool.kind === "http" ? " (the request is sent)" : ""}.</p>
        <Field label="Workspace (working folder)"><Select value={wsId} onChange={setWs} options={ws.map((w) => ({ value: w.id, label: w.name }))} empty="No workspaces" /></Field>
        <Field label="Input (JSON)"><textarea class="mono" rows={5} value={input} onInput={(e) => setInput(e.currentTarget.value)} /></Field>
        <div class="row"><Button primary icon="play" disabled={busy || !wsId} onClick={() => void run()}>{busy ? "Running…" : "Run"}</Button></div>
        {out && <div><div class="row"><span class="eyebrow">Result</span><Badge tone={out.ok ? "ok" : "danger"}>{out.ok ? "OK" : "Failed"}{out.exit !== undefined ? ` · exit ${out.exit}` : out.status ? ` · HTTP ${out.status}` : ""}</Badge></div><pre class="codeblock tool-out">{out.output || "(no output)"}</pre></div>}
      </div>
    </Sheet>
  );
}
