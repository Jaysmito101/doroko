import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Block } from "../../shared/agentchat.ts";
import { rpc, toast } from "../api.ts";
import { Icon } from "../icons.tsx";
import { href } from "../router.ts";
import { Badge, Button, IconButton, Sheet } from "../ui.tsx";
import { duration } from "./activity.ts";
import { lineLevel, type LineLevel } from "./loglevel.ts";

/**
 * A background process an agent started: a small terminal. Closed, it shows the latest line as it is printed; open, the live output with
 * search, an errors-only view, wrapping, copy and full screen.
 */
type ProcB = Extract<Block, { k: "process" }>;
type Row = { n: number; text: string; level: LineLevel };
type Follow = { rows?: [n: number, err: 0 | 1, text: string][]; output?: string; last: number; rev: number; done?: boolean; partial?: string; gap?: boolean };
type Log = { rows: Row[]; partial: string; cut: boolean };
const KEEP_ROWS = 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const row = (n: number, text: string): Row => ({ n, text, level: lineLevel(text) });

/** The output, live while `watching`: each request is answered when there is something new (daemon/procs.ts follow), then the next is sent. */
function useProcessLog(devId: string, threadId: string, id: string, watching: boolean, open: boolean) {
  const [log, setLog] = useState<Log | null>(null);
  const [problem, setProblem] = useState("");
  const at = useRef({ after: 0, rev: -1, done: false, old: false }); // kept while closed, so opening it again continues where it was
  const opened = useRef(open); opened.current = open;
  useEffect(() => {
    if (!watching || at.current.done || (at.current.old && !open)) return;
    let alive = true;
    void (async () => {
      for (let fails = 0; alive;) {
        try {
          const { after, rev } = at.current;
          const r = await rpc<Follow>(devId, "chat.process.logs", { thread: threadId, id, tail: KEEP_ROWS, after, rev, wait: 12_000 });
          if (!alive) return;
          fails = 0; setProblem("");
          if (!r.rows) { // a daemon from before live output: ask again every so often, and only while someone looks
            at.current.old = true;
            setLog({ rows: (r.output ?? "").split("\n").map((t, n) => row(n, t)), partial: "", cut: false });
            if (!opened.current) return;
            await sleep(2000); continue;
          }
          const add = r.rows.map(([n, , t]) => row(n, t));
          setLog((p) => {
            const all = r.gap ? add : [...(p?.rows ?? []), ...add];
            return { rows: all.slice(-KEEP_ROWS), partial: r.partial ?? "", cut: !!p?.cut || !!r.gap || all.length > KEEP_ROWS };
          });
          at.current = { after: r.last, rev: r.rev, done: !!r.done, old: false };
          if (r.done) return;
        } catch (e) {
          if (!alive) return;
          if (/no background process|unknown thread/i.test((e as Error).message)) { at.current.done = true; setProblem("The output is no longer on the device"); return; }
          setProblem("Reconnecting…"); // what is shown stays; the next answer continues after it
          await sleep(Math.min(8000, 500 * 2 ** fails++));
        }
      }
    })();
    return () => { alive = false; };
  }, [devId, threadId, id, watching, open]);
  return { log, problem };
}

/** The text with every match of the search marked. */
function Marked({ text, find }: { text: string; find: string }) {
  if (!find) return <>{text || " "}</>;
  const out = [], low = text.toLowerCase();
  let from = 0;
  for (let i = low.indexOf(find); i >= 0; i = low.indexOf(find, from)) { out.push(text.slice(from, i), <mark key={i}>{text.slice(i, i + find.length)}</mark>); from = i + find.length; }
  return <>{out}{text.slice(from)}</>;
}

function LogView({ log, problem, full, onFull }: { log: Log | null; problem: string; full?: boolean; onFull?: () => void }) {
  const [search, setSearch] = useState("");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [seen, setSeen] = useState<number | null>(null); // null: following the end; else the last line there was when the person scrolled up
  const box = useRef<HTMLDivElement>(null);
  const find = search.trim().toLowerCase();
  const rows = log?.rows ?? [];
  const errors = useMemo(() => rows.reduce((n, r) => n + (r.level === "error" ? 1 : 0), 0), [log]);
  const shown = useMemo(() => rows.filter((r) => (!onlyErrors || r.level === "error") && (!find || r.text.toLowerCase().includes(find))), [log, find, onlyErrors]);
  const partial = log?.partial && !onlyErrors && !find ? log.partial : "";
  const last = shown.at(-1)?.n ?? 0;
  const fresh = seen === null ? 0 : shown.reduce((n, r) => n + (r.n > seen ? 1 : 0), 0);
  useLayoutEffect(() => {
    const el = box.current, sel = getSelection();
    if (!el || seen !== null || (sel && !sel.isCollapsed && el.contains(sel.anchorNode))) return; // never move text someone is selecting
    el.scrollTop = el.scrollHeight;
  }, [log, seen, find, onlyErrors, wrap]);
  const copy = () => void navigator.clipboard.writeText([...shown.map((r) => r.text), ...(partial ? [partial] : [])].join("\n"))
    .then(() => toast(`Copied ${shown.length} line${shown.length === 1 ? "" : "s"}`), () => toast("Could not copy", true));
  return (
    <div class={"plog" + (full ? " is-full" : "")}>
      <div class="plog-bar">
        <label class="plog-find"><Icon name="search" size={14} />
          <input type="search" value={search} placeholder="Search output" aria-label="Search output" onInput={(e) => setSearch(e.currentTarget.value)} />
          {find && <span class="faint xs">{shown.length}</span>}
        </label>
        {(errors > 0 || onlyErrors) && <button type="button" class="plog-tog is-bad" aria-pressed={onlyErrors} onClick={() => setOnlyErrors(!onlyErrors)}>{errors} error{errors === 1 ? "" : "s"}</button>}
        <button type="button" class="plog-tog" aria-pressed={wrap} title="Wrap long lines" onClick={() => setWrap(!wrap)}>Wrap</button>
        <IconButton icon="copy" label="Copy the lines shown" disabled={!shown.length} onClick={copy} />
        {onFull && <IconButton icon="maximize" label="Full screen" onClick={onFull} />}
      </div>
      <div class="plog-body">
        <div class={"plog-lines" + (wrap ? "" : " no-wrap")} ref={box} tabIndex={0} role="log" aria-live="off" aria-label="Process output"
          onScroll={(e) => { const el = e.currentTarget, end = el.scrollHeight - el.scrollTop - el.clientHeight < 24; setSeen((s) => end ? null : s ?? last); }}>
          {log?.cut && !find && !onlyErrors && <div class="plog-note">Older output is not shown</div>}
          {shown.map((r) => <div key={r.n} class={r.level ? `is-${r.level}` : undefined}><Marked text={r.text} find={find} /></div>)}
          {partial && <div>{partial}</div>}
          {!shown.length && !partial && <div class="plog-note">{!log ? "Loading…" : find || onlyErrors ? "No matching lines" : "No output yet"}</div>}
        </div>
        {seen !== null && <button type="button" class="plog-latest" onClick={() => setSeen(null)}><Icon name="arrow-down" size={14} />{fresh ? `${fresh} new line${fresh === 1 ? "" : "s"}` : "Latest"}</button>}
      </div>
      {problem && <div class="plog-problem" role="status"><Icon name="alert" size={14} />{problem}</div>}
    </div>
  );
}

/** How long it has been running, ticking. */
function Elapsed({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  return <>{duration(Date.now() - since)}</>;
}

export function ProcessCard({ b, devId, threadId }: { b: ProcB; devId: string; threadId: string }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const running = b.state === "running", good = b.state === "exited" && b.code === 0;
  const { log, problem } = useProcessLog(devId, threadId, b.id, running || open, open);
  const stop = async () => {
    setBusy(true);
    try { await rpc(devId, "chat.process.stop", { thread: threadId, id: b.id }); } catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  const latest = running ? log?.partial.trim() || log?.rows.findLast((r) => r.text.trim())?.text : undefined;
  return (
    <div class={"pcard" + (running ? " is-live" : "")}>
      <div class="pcard-head">
        <button type="button" class="pcard-open" aria-expanded={open} title={open ? "Hide output" : "Show output"} onClick={() => setOpen(!open)}>
          <Icon name={open ? "chevron-down" : "chevron-right"} size={16} />
          <span class={"rcard-dot" + (running ? " on" : good ? " ok" : b.state === "exited" ? " bad" : "")} aria-hidden="true" />
          <span class="pcard-name truncate">{b.name}</span>
          {running ? <span class="pcard-time">{busy ? "stopping…" : <Elapsed since={b.at} />}</span> : <>
            <Badge tone={good ? "ok" : b.state === "stopped" ? "neutral" : "danger"}>{b.state === "stopped" ? "Stopped" : good ? "Done" : `Failed · exit ${b.code ?? "?"}`}</Badge>
            {b.endedAt && <span class="pcard-time">{duration(b.endedAt - b.at)}</span>}
          </>}
        </button>
        {running && <Button sm ghost danger icon="stop" disabled={busy} onClick={() => void stop()}>Stop</Button>}
      </div>
      <div class="pcard-line truncate" title={b.command}>{!open && latest ? latest : <><span class="pcard-prompt" aria-hidden="true">$ </span>{b.command}</>}</div>
      {!!b.urls?.length && <div class="pcard-urls">{b.urls.map((u) => (
        <a key={u} class="preview-chip" href={href(["browser"], { dev: devId, url: u })} title={`Open ${u} in the remote browser on this device`}><Icon name="globe" size={13} /><span>Preview</span><span class="mono faint">{u.replace(/^https?:\/\//, "")}</span></a>
      ))}</div>}
      {open && !full && <LogView log={log} problem={problem} onFull={() => setFull(true)} />}
      {full && <Sheet title={b.name} full onClose={() => setFull(false)}><LogView log={log} problem={problem} full /></Sheet>}
    </div>
  );
}
