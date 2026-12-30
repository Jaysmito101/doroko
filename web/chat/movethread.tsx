import { useState } from "preact/hooks";
import type { ThreadTree, Turn } from "../../shared/agentchat.ts";
import { ago, rpc, toast, useLoad } from "../api.ts";
import { Icon } from "../icons.tsx";
import { Button, ErrorBox, Sheet, Spinner } from "../ui.tsx";
import type { Place } from "./message.tsx";

/** An agent wrote in the wrong place: its message goes to a thread of the channel. */
export function MoveToThread({ at, turn, onClose }: { at: Place; turn: Turn; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const { data, error, reload } = useLoad(() => rpc<ThreadTree>(at.devId, "chat.tree", { thread: at.threadId }), [at.devId, at.threadId]);
  const move = (to?: string) => {
    setBusy(true);
    rpc(at.devId, "chat.move", { thread: at.threadId, turn: turn.id, ...(to ? { to } : {}) }).then(() => { toast("Moved to the thread"); onClose(); }, (e) => { setBusy(false); toast((e as Error).message, true); });
  };
  const open = (data?.nodes ?? []).filter((n) => n.depth && !n.resolved && n.id !== at.threadId).sort((a, b) => (b.at ?? b.updatedAt) - (a.at ?? a.updatedAt));
  return (
    <Sheet title="Move to a thread" onClose={onClose}>
      {error && !data ? <ErrorBox msg={error} retry={reload} /> : !data ? <Spinner /> : <>
        <Button block icon="plus" disabled={busy} onClick={() => move()}>New thread under the message before</Button>
        {open.length > 0 && <ul class="tmap-list">{open.map((n) => <li key={n.id}><div class="tmap-line"><button type="button" class="tmap-row" disabled={busy} onClick={() => move(n.id)}>
          <Icon name="thread" size={14} /><span class="tmap-main"><span class="tmap-top"><span class="tmap-title truncate">{n.title.replace(/^↳\s*/, "")}</span><span class="tmap-when">{ago(n.at ?? n.updatedAt)}</span></span>
            {n.preview && <span class="tmap-sub truncate">{n.preview}</span>}</span></button></div></li>)}</ul>}
      </>}
    </Sheet>
  );
}
