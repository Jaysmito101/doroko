import { useState } from "preact/hooks";
import type { Block } from "../../shared/agentchat.ts";
import { rpc, toast } from "../api.ts";
import { Icon } from "../icons.tsx";
import { Badge, Button } from "../ui.tsx";

/** Cards for what an agent runs or records through the bridge: checkpoints and waits (background processes: processcard.tsx). They update after the reply ends. */
type CheckB = Extract<Block, { k: "checkpoint" }>;
type WaitB = Extract<Block, { k: "wait" }>;

const ago = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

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
