import { useEffect, useRef, useState } from "preact/hooks";
import type { Block } from "../../shared/agentchat.ts";
import { rpc, toast } from "../api.ts";
import { Icon } from "../icons.tsx";
import { href } from "../router.ts";
import { Badge, Button } from "../ui.tsx";
import { duration } from "./activity.ts";

/** Cards for what an agent runs or records through the bridge: background processes, checkpoints and waits. They update after the reply ends. */
type ProcB = Extract<Block, { k: "process" }>;
type CheckB = Extract<Block, { k: "checkpoint" }>;
type WaitB = Extract<Block, { k: "wait" }>;

const ago = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function ProcessCard({ b, devId, threadId }: { b: ProcB; devId: string; threadId: string }) {
  const [logs, setLogs] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const pre = useRef<HTMLPreElement>(null);
  const running = b.state === "running";
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const load = async () => {
      try {
        const r = await rpc<{ output: string }>(devId, "chat.process.logs", { thread: threadId, id: b.id, tail: 300 });
        if (!alive) return;
        const el = pre.current, stick = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        setLogs(r.output);
        if (stick) requestAnimationFrame(() => { if (pre.current) pre.current.scrollTop = pre.current.scrollHeight; });
      } catch (e) { if (alive) setLogs(`(${(e as Error).message})`); }
    };
    void load();
    const t = running ? setInterval(load, 2500) : undefined;
    return () => { alive = false; clearInterval(t); };
  }, [open, running, devId, threadId, b.id]);
  const stop = async () => {
    setBusy(true);
    try { await rpc(devId, "chat.process.stop", { thread: threadId, id: b.id }); } catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  return (
    <div class={"rcard rcard-proc" + (running ? " is-live" : "")}>
      <div class="rcard-row">
        <span class={"rcard-dot" + (running ? " on" : b.state === "exited" && b.code === 0 ? " ok" : b.state === "exited" ? " bad" : "")} aria-hidden="true" />
        <Icon name="terminal" size={14} />
        <span class="rcard-name truncate" title={b.command}>{b.name}</span>
        {running ? <span class="faint xs">running · since {ago(b.at)}</span>
          : <Badge tone={b.state === "exited" && b.code === 0 ? "ok" : b.state === "stopped" ? "neutral" : "danger"}>{b.state === "stopped" ? "stopped" : `exit ${b.code ?? "?"}`}</Badge>}
        {!running && b.endedAt && <span class="faint xs">{duration(b.endedAt - b.at)}</span>}
        <span class="rcard-acts">
          <Button sm ghost aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide output" : "Output"}</Button>
          {running && <Button sm ghost danger disabled={busy} onClick={() => void stop()}>{busy ? "Stopping…" : "Stop"}</Button>}
        </span>
      </div>
      <code class="rcard-cmd truncate" title={b.command}>{b.command}</code>
      {!!b.urls?.length && <div class="rcard-urls">{b.urls.map((u) => (
        <a key={u} class="preview-chip" href={href(["browser"], { dev: devId, url: u })} title={`Open ${u} in the remote browser on this device`}><Icon name="globe" size={13} /><span>Preview</span><span class="mono faint">{u.replace(/^https?:\/\//, "")}</span></a>
      ))}</div>}
      {open && <pre class="rcard-log" ref={pre} tabIndex={0}>{logs === null ? "Loading…" : logs || "(no output yet)"}</pre>}
    </div>
  );
}

export function CheckpointCard({ b, devId, threadId, running }: { b: CheckB; devId: string; threadId: string; running: boolean }) {
  const [busy, setBusy] = useState(false);
  const restore = async () => {
    if (!confirm(`Put the workspace back to the checkpoint "${b.name}"? Files changed since then go back to how they were, and files created since are deleted. Ignored files (like node_modules) and secret files are left alone.`)) return;
    setBusy(true);
    try {
      const r = await rpc<{ restored: number; removed: number; skipped: string[] }>(devId, "chat.checkpoint.restore", { thread: threadId, id: b.id });
      toast(`Restored "${b.name}": ${r.restored} file${r.restored === 1 ? "" : "s"} put back, ${r.removed} removed${r.skipped.length ? `, ${r.skipped.length} left alone` : ""}`);
    } catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  return (
    <div class="rcard rcard-chip">
      <Icon name="save" size={14} />
      <span class="truncate">Checkpoint <b>{b.name}</b></span>
      <span class="faint xs">{ago(b.at)} · {b.files} file{b.files === 1 ? "" : "s"} changed vs last commit</span>
      {b.restoredAt && <Badge tone="accent">restored {ago(b.restoredAt)}</Badge>}
      <span class="rcard-acts"><Button sm ghost icon="undo" disabled={busy || running} title={running ? "Wait for the reply to finish" : undefined} onClick={() => void restore()}>{busy ? "Restoring…" : "Restore"}</Button></span>
    </div>
  );
}

export function WaitCard({ b, devId, threadId }: { b: WaitB; devId: string; threadId: string }) {
  const [busy, setBusy] = useState(false);
  const waiting = b.state === "waiting";
  const cancel = async () => {
    setBusy(true);
    try { await rpc(devId, "chat.wait.cancel", { thread: threadId, id: b.id }); } catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  return (
    <div class={"rcard rcard-chip" + (waiting ? " is-live" : "")}>
      <Icon name="history" size={14} />
      <span class="truncate">{waiting ? "Waiting for" : b.state === "happened" ? "Done waiting for" : b.state === "timeout" ? "Gave up waiting for" : "Stopped waiting for"} <b>{b.what}</b></span>
      {waiting && <span class="faint xs">until {ago(b.until)}{b.resume ? " · continues the conversation when it happens" : ""}</span>}
      {!waiting && b.detail && <span class="faint xs truncate">{b.detail}</span>}
      {waiting && <span class="rcard-acts"><Button sm ghost disabled={busy} onClick={() => void cancel()}>Cancel</Button></span>}
    </div>
  );
}
