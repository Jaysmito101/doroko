import { useEffect, useMemo, useState } from "preact/hooks";
import type { Card, ChannelWorkspace } from "../shared/channel.ts";
import type { FlowInput, Rules } from "../shared/channelflow.ts";
import { rpc, toast } from "./api.ts";
import { FileList, PatchDiff } from "./patchchanges.tsx";
import { splitDiff } from "./patchmodel.ts";
import { href } from "./router.ts";
import { Button, Empty, Field, Notice, Select, Sheet, Spinner } from "./ui.tsx";

export type CardDetail = { card: Card; rules: Rules; blockers: string[] };
export type FlowCall = <T = CardDetail>(input: FlowInput) => Promise<T>;
export const cardFlow = (dev: string, thread: string): FlowCall => (input) => rpc(dev, "channel.flow", { thread, input });

export function ChannelReview({ detail, revision, workspaces, call, onChange, onClose }: {
  detail: CardDetail; revision: number; workspaces: ChannelWorkspace[]; call: FlowCall; onChange: (r: CardDetail) => void; onClose: () => void;
}) {
  const card = detail.card, record = card.flow!.revisions!.find((r) => r.no === revision)!;
  const review = card.flow?.reviews?.[revision], threads = review?.comments ?? [];
  const [patch, setPatch] = useState<string>(), [file, pick] = useState(""), [message, setMessage] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [target, setTarget] = useState(""), [replyTo, setReplyTo] = useState(""), [reply, setReply] = useState("");
  const [transfer, setTransfer] = useState("");
  useEffect(() => {
    let live = true;
    const read = async () => {
      let offset = 0, text = "";
      const decoder = new TextDecoder();
      for (;;) {
        const chunk = await call<{ data: string; next: number | null }>({ action: "diff", card: card.id, revision, offset });
        if (!live) return;
        text += decoder.decode(Uint8Array.from(atob(chunk.data), (b) => b.charCodeAt(0)), { stream: chunk.next !== null });
        if (chunk.next === null) { setPatch(text); return; }
        if (chunk.next <= offset || chunk.next > record.bytes) throw new Error("Patch page out of range");
        offset = chunk.next;
      }
    };
    void read().catch((e) => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [card.id, revision]);
  const files = useMemo(() => splitDiff(patch ?? "", record.files), [patch, record]);
  const selected = files.find((x) => x.path === file) ?? files[0];
  const inline = threads.flatMap((c) => c.file && c.line && c.side ? [{ id: c.id, file: c.file, line: c.line, side: c.side, text: c.by.name + " · " + c.text, createdAt: c.at }] : []);
  const act = async (input: FlowInput) => {
    try { setError(""); onChange(await call(input)); } catch (e) { toast((e as Error).message, true); throw e; }
  };
  const submit = async (action: "review" | "qa", pass: boolean) => {
    if (!message.trim() || busy) return;
    setBusy(true);
    try { await act({ action, pass, revision, card: card.id, text: message }); setMessage(""); } catch {} finally { setBusy(false); }
  };
  const destinations = workspaces.filter((w) => w.dev !== record.dev || w.ws !== record.ws);
  const share = async (transfer?: "branch") => {
    const w = destinations.find((d) => d.dev + "/" + d.ws === target);
    if (!w || busy) return;
    setBusy(true); setTransfer("");
    try {
      const result = await call<{ conflicts: string[]; files: number; commits: number; left?: string }>({ action: "share", card: card.id, revision, dev: w.dev, ws: w.ws, transfer });
      setTransfer(result.conflicts.length ? "Resolve conflicts in " + result.conflicts.join(", ") : "Shared " + result.files + " changed file(s) and " + result.commits + " commit(s) with " + w.name + (result.left ? ". Temporary branch remains: " + result.left : ""));
    } catch (e) { setTransfer((e as Error).message); } finally { setBusy(false); }
  };
  return <Sheet title={"Revision " + revision + " · #" + card.id} onClose={onClose} large big scrollable>
    <div class="stack">
      <p>{record.summary}</p>
      <p class="faint small">{record.by.name} · {record.name} · {record.device}{record.thread && <> · <a href={href(["c", record.dev, record.ws, record.thread])}>Open worker chat</a></>}</p>
      {error && <Notice tone="warn">{error}</Notice>}
      {patch === undefined && !error && <Spinner />}
      {patch !== undefined && (selected ? <div class="channel-diff">
        <FileList files={files} active={selected.path} onPick={pick} comments={inline} />
        <div class="channel-diff-file">
          <h3>{selected.path}</h3>
          <PatchDiff file={selected} comments={inline.filter((c) => c.file === selected.path)} canComment canEdit={false} layout="unified" wrap={false} droppedHunks={[]} onHunkDecision={() => {}}
            onAdd={async (file, line, side, text) => { await act({ action: "comment", card: card.id, revision, file, line, side, text }); }} />
        </div>
      </div> : <Empty icon="file" title="No text diff for this revision" />)}
      {destinations.length > 0 && <div class="board-acts">
        <Select label="Share to workspace" value={target} options={destinations.map((w) => ({ value: w.dev + "/" + w.ws, label: w.name + " · " + w.device }))} onChange={setTarget} />
        <Button sm disabled={busy || !target} onClick={() => void share()}>Share patch</Button>
        <Button sm disabled={busy || !target} title="Uses a temporary branch on the shared Git remote" onClick={() => void share("branch")}>Share commits via Git</Button>
      </div>}
      {transfer && <p class="small" role="status">{transfer}</p>}
      {threads.length > 0 && <section class="stack">
        <h3>Review threads</h3>
        {threads.filter((c) => !c.parent).map((c) => <article key={c.id} class="channel-comment">
          <p class="small"><b>{c.by.name}</b> · {c.file} · line {c.line}{c.resolved ? " · Resolved" : ""}</p>
          <p>{c.text}</p>
          {threads.filter((r) => r.parent === c.id).map((r) => <p key={r.id} class="channel-reply"><b>{r.by.name}</b> {r.text}</p>)}
          <div class="board-acts">
            <Button sm ghost onClick={() => { setReplyTo(c.id); setReply(""); }}>Reply</Button>
            <Button sm ghost onClick={() => void act({ action: "resolve", card: card.id, revision, comment: c.id, resolved: !c.resolved }).catch(() => {})}>{c.resolved ? "Reopen" : "Resolve"}</Button>
          </div>
          {replyTo === c.id && <form class="stack" onSubmit={(e) => { e.preventDefault(); if (reply.trim()) void act({ action: "comment", card: card.id, revision, parent: c.id, text: reply }).then(() => setReplyTo(""), () => {}); }}>
            <textarea rows={2} maxLength={2000} value={reply} aria-label="Reply" onInput={(e) => setReply(e.currentTarget.value)} />
            <Button sm type="submit" disabled={!reply.trim()}>Post reply</Button>
          </form>}
        </article>)}
      </section>}
      <section class="stack">
        <h3>Review and QA</h3>
        {(review?.decisions ?? []).map((d) => <div key={d.by.id + d.kind} class="channel-comment"><b>{d.by.name} · {d.kind === "qa" ? d.pass ? "QA passed" : "QA failed" : d.pass ? "Approved" : "Changes requested"}</b><p>{d.text}</p></div>)}
        {card.state !== "done" && revision === card.flow?.revisions?.at(-1)?.no && <>
          <Field label="Review notes or QA evidence"><textarea rows={3} maxLength={2000} aria-label="Review notes or QA evidence" value={message} onInput={(e) => setMessage(e.currentTarget.value)} /></Field>
          <div class="board-acts">
            <Button sm primary disabled={busy || !message.trim()} onClick={() => void submit("review", true)}>Approve</Button>
            <Button sm disabled={busy || !message.trim()} onClick={() => void submit("review", false)}>Request changes</Button>
            <Button sm disabled={busy || !message.trim()} onClick={() => void submit("qa", true)}>Pass QA</Button>
            <Button sm disabled={busy || !message.trim()} onClick={() => void submit("qa", false)}>Fail QA</Button>
          </div>
        </>}
      </section>
    </div>
  </Sheet>;
}
