import { useEffect, useState } from "preact/hooks";
import { rpc, toast, useLoad } from "./api.ts";
import { Badge, Button, ErrorBox, Header, Notice, Spinner } from "./ui.tsx";

type Choice = "ours" | "theirs" | "both";
type Seg = { kind: "text"; text: string } | { kind: "conflict"; ours: string; theirs: string; base?: string; oursLabel: string; theirsLabel: string };
type Data = { path: string; segments: Seg[]; count: number; malformed: boolean };

const lastLines = (t: string, n: number) => t.split("\n").filter((_, i, a) => i < a.length - 1 || a[i] !== "").slice(-n).join("\n");
const firstLines = (t: string, n: number) => t.split("\n").slice(0, n).join("\n");

/**
 * Resolve one conflicted file. Each conflict shows both versions; you choose current, incoming or both. Only those choices are
 * sent to the device: it re-reads the file itself and writes the result, so the dashboard can never push arbitrary content.
 */
export function ConflictResolver({ devId, wsId, path, onClose, onDone }: { devId: string; wsId: string; path: string; onClose: () => void; onDone: () => void }) {
  const { data, error, loading } = useLoad(() => rpc<Data>(devId, "git.conflicts", { ws: wsId, path }), [devId, wsId, path]);
  const [choices, setChoices] = useState<(Choice | null)[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (data) setChoices(Array(data.count).fill(null)); }, [data]);

  const send = async (body: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { await rpc(devId, "git.resolve", { ws: wsId, path, ...body }); toast(ok); onDone(); }
    catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  const whole = (mode: "ours" | "theirs") => {
    if (!confirm(`Use the ${mode === "ours" ? "current" : "incoming"} version of ${path} for the whole file? The other side's changes to this file are dropped.`)) return;
    void send({ mode }, "File resolved and staged");
  };

  const allChosen = choices.length > 0 && choices.every(Boolean);
  const set = (i: number, c: Choice) => setChoices((cs) => cs.map((x, k) => (k === i ? c : x)));
  let n = -1;
  return (
    <div class="viewer">
      <Header title={path.split("/").pop() ?? path} sub={`Resolve conflicts · ${path}`} onBack={onClose} />
      <div class="viewbody pad stack loose">
        {error && <ErrorBox msg={error} />}
        {loading && !data && <Spinner />}
        {data && <>
          <Notice tone="warn">
            <b>Current</b> is the branch you are on; <b>incoming</b> is what is being merged in. Pick what to keep for each conflict, or take a whole side.
          </Notice>
          <div class="cluster">
            <Button sm disabled={busy} onClick={() => whole("ours")}>Take current for the whole file</Button>
            <Button sm disabled={busy} onClick={() => whole("theirs")}>Take incoming for the whole file</Button>
          </div>
          {(data.malformed || data.count === 0) && <Notice tone="danger">The conflict markers in this file could not be read as blocks. Take one side for the whole file, or fix it on the device.</Notice>}

          {data.segments.map((s, k) => {
            if (s.kind === "text") {
              const prev = k > 0, next = k < data.segments.length - 1;
              const ctx = (prev ? lastLines(s.text, 2) : "") + (prev && next ? "\n…\n" : "") + (next ? firstLines(s.text, 2) : "");
              return data.count > 0 && ctx.trim() ? <pre class="ctx" key={k}>{prev && !next ? lastLines(s.text, 2) : !prev && next ? firstLines(s.text, 2) : ctx}</pre> : null;
            }
            const i = ++n, c = choices[i];
            return (
              <div class="conflict" key={k}>
                <div class="conflict-head"><span>Conflict {i + 1} of {data.count}</span>{c ? <Badge tone="ok">{c === "ours" ? "keeping current" : c === "theirs" ? "keeping incoming" : "keeping both"}</Badge> : <Badge tone="warn">undecided</Badge>}</div>
                <div class="conflict-sides">
                  <div class={"side side-ours" + (c === "ours" || c === "both" ? " picked" : "")}><div class="side-label">Current · {s.oursLabel || "HEAD"}</div><pre>{s.ours || "(nothing)"}</pre></div>
                  <div class={"side side-theirs" + (c === "theirs" || c === "both" ? " picked" : "")}><div class="side-label">Incoming · {s.theirsLabel || "other branch"}</div><pre>{s.theirs || "(nothing)"}</pre></div>
                </div>
                <div class="conflict-pick">
                  <Button sm class={c === "ours" ? "btn-on" : ""} onClick={() => set(i, "ours")}>Keep current</Button>
                  <Button sm class={c === "theirs" ? "btn-on" : ""} onClick={() => set(i, "theirs")}>Keep incoming</Button>
                  <Button sm class={c === "both" ? "btn-on" : ""} onClick={() => set(i, "both")}>Keep both</Button>
                </div>
              </div>
            );
          })}

          {data.count > 0 && <Button primary block disabled={busy || !allChosen} onClick={() => send({ choices }, "File resolved and staged")}>
            {allChosen ? "Resolve and stage this file" : `Choose for all ${data.count} conflict${data.count === 1 ? "" : "s"} first`}
          </Button>}
        </>}
      </div>
    </div>
  );
}
