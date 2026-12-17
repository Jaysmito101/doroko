import { useState } from "preact/hooks";
import type { ThreadSummary } from "../../shared/agentchat.ts";
import { ago, fmtSize, rpc, toast, useLoad } from "../api.ts";
import { Button, Empty, ErrorBox, Notice, Sheet, Spinner } from "../ui.tsx";

type Session = { id: string; title: string; updatedAt: number; size: number; thread?: string };

/**
 * Conversations that were not started in Doroko: the sessions Claude Code kept for this workspace's folder. Picking one brings it in as an
 * ordinary conversation, and the next message resumes that very session. Nothing is read until you pick it.
 */
export function ImportSheet({ devId, wsId, onClose, onOpen }: { devId: string; wsId: string; onClose: () => void; onOpen: (thread: string) => void }) {
  const list = useLoad(() => rpc<Session[]>(devId, "chat.native.list", { ws: wsId, agent: "claude-code" }), [devId, wsId]);
  const [busy, setBusy] = useState("");
  const old = !!list.error && /invalid request|unknown method/i.test(list.error);
  const bring = async (s: Session) => {
    if (s.thread) { onOpen(s.thread); return; }
    setBusy(s.id);
    try {
      const t = await rpc<ThreadSummary>(devId, "chat.native.import", { ws: wsId, agent: "claude-code", session: s.id });
      toast("Brought in"); onOpen(t.id);
    } catch (e) { toast((e as Error).message, true); setBusy(""); }
  };
  return (
    <Sheet title="Import from Claude Code" large scrollable onClose={onClose}>
      <div class="stack">
        <p class="small faint">Sessions Claude Code kept for this workspace's folder on this device, newest first. A session you bring in becomes a normal conversation here, and your next message continues it. Nothing is copied off the device.</p>
        {old ? <Notice tone="warn">Update this device's daemon to import conversations.</Notice>
          : list.error ? <ErrorBox msg={list.error} retry={list.reload} />
          : list.loading && !list.data ? <Spinner />
          : !list.data?.length ? <Empty icon="message" title="Nothing to import">No Claude Code sessions were found for this workspace's folder.</Empty>
          : <div class="list">{list.data.map((s) => (
            <div class="item" key={s.id}>
              <span class="item-main"><span class="item-title truncate">{s.title}</span><span class="item-sub">{ago(s.updatedAt)} · {fmtSize(s.size)}{s.thread ? " · already in Doroko" : ""}</span></span>
              <span class="item-end"><Button sm primary={!s.thread} disabled={!!busy} onClick={() => void bring(s)}>{busy === s.id ? "Importing…" : s.thread ? "Open" : "Import"}</Button></span>
            </div>
          ))}</div>}
      </div>
    </Sheet>
  );
}
