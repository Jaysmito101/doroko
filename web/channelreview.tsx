import { useEffect, useMemo, useState } from "preact/hooks";
import type { Card, ChannelWorkspace } from "../shared/channel.ts";
import type { ComponentChildren } from "preact";
import { type Comment, type Decision, type FlowInput, type Revision, type Rules } from "../shared/channelflow.ts";
import { YOU } from "../shared/follow.ts";
import { ago, rpc, toast } from "./api.ts";
import { Markdown } from "./chat/Markdown.tsx";
import { FileList, PatchDiff } from "./patchchanges.tsx";
import { splitDiff } from "./patchmodel.ts";
import { href } from "./router.ts";
import { Badge, Button, Disclosure, Empty, Notice, Segmented, Select, Sheet, Spinner } from "./ui.tsx";

export type CardDetail = { card: Card; rules: Rules; blockers: string[] };
export type FlowCall = <T = CardDetail>(input: FlowInput) => Promise<T>;
export const cardFlow = (dev: string, thread: string): FlowCall => (input) => rpc(dev, "channel.flow", { thread, input });

type Face = (who: { id: string; name: string }) => ComponentChildren;
const nameOf = (d: { by: { id: string; name: string } }) => d.by.id === YOU ? "You" : d.by.name;
const openOf = (l: Comment[] = []) => l.filter((c) => !c.parent && !c.resolved);
/** How a revision came out: its verdicts in one word. */
function outcome(card: Card, r: Revision, waits?: string): { tone: "ok" | "warn" | "neutral"; text: string } {
  const l = card.flow?.reviews?.[r.no]?.decisions ?? [], latest = card.flow?.revisions?.at(-1)?.no === r.no;
  if (card.state === "cancelled") return { tone: "neutral", text: "Cancelled" };
  if (l.some((d) => !d.pass)) return { tone: "warn", text: "Changes requested" };
  if (!latest) return { tone: "neutral", text: "Replaced" };
  if (card.state === "done" || l.length && !waits) return { tone: "ok", text: l.length ? "Approved" : "Done" };
  return { tone: "neutral", text: l.length ? "Partly approved" : "In review" };
}
const Verdict = ({ d, face }: { d: Decision; face: Face }) => <div class={"round-verdict" + (d.pass ? " ok" : " warn")}>{face(d.by)}<div>
  <p class="small"><b>{nameOf(d)}</b> {d.pass ? "approved it" : "asked for changes"} <span class="faint">{ago(d.at)}</span></p><div class="round-text"><Markdown text={d.text} /></div></div></div>;

/** The verdict of the person. Approving needs no words; comments in the changes go along with a request. */
export function VerdictForm({ card, revision, comments, call, onDone }: { card: string; revision: number; comments: number; call: FlowCall; onDone: (r: CardDetail) => void }) {
  const [text, setText] = useState(""), [busy, setBusy] = useState(false), some = comments === 1 ? "1 open comment" : comments + " open comments";
  const send = async (pass: boolean) => {
    if (busy) return;
    setBusy(true);
    try { onDone(await call({ action: "review", card, revision, pass, text: text.trim() || (pass ? "Approved" : "See the open comments.") })); setText(""); }
    catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  return <div class="round-form">
    <textarea rows={2} maxLength={2000} aria-label="Your review" placeholder={comments ? `Anything to add to the ${some}?` : "What has to change? Not needed to approve."} value={text} onInput={(e) => setText(e.currentTarget.value)} />
    <div class="board-acts"><Button sm primary disabled={busy} onClick={() => void send(true)}>Approve</Button><Button sm disabled={busy || !text.trim() && !comments} onClick={() => void send(false)}>Request changes</Button></div>
  </div>;
}

/** The work on a card as it went: each revision with what was said about it, the newest open. */
export function Rounds({ detail, call, face, onOpen, onChange }: { detail: CardDetail; call: FlowCall; face: Face; onOpen: (no: number) => void; onChange: (r: CardDetail) => void }) {
  const card = detail.card, list = card.flow?.revisions ?? [], newest = list.at(-1)?.no;
  const [open, setOpen] = useState<number | undefined>(newest);
  useEffect(() => setOpen(newest), [newest]);
  if (!list.length) return null;
  return <ol class="rounds" aria-label="Revisions">{[...list].reverse().map((r) => {
    const review = card.flow?.reviews?.[r.no], end = outcome(card, r, r.no === newest ? detail.blockers.join() : ""), on = open === r.no, comments = openOf(review?.comments).length;
    return <li key={r.no} class={on ? "open" : ""}>
      <button type="button" class="round-head" aria-expanded={on} onClick={() => setOpen(on ? undefined : r.no)}>
        {face(r.by)}<b>Revision {r.no}</b><span class="faint small truncate">{r.by.name} · {ago(r.at)}</span><Badge tone={end.tone}>{end.text}</Badge>
      </button>
      {on && <div class="round-body">
        <div class="round-text"><Markdown text={r.summary} /></div>
        {r.branch && <p class="small faint truncate">Branch {r.branch}{card.flow?.landed !== r.no ? "" : card.flow.pr?.no === r.no ? `, in pull request #${card.flow.pr.number}` : card.flow.left?.no === r.no ? card.flow.left.remote ? `, pushed to ${card.flow.left.remote}, not merged` : ", not merged" : ", merged"}</p>}
        <button type="button" class="round-files" onClick={() => onOpen(r.no)}><span class="truncate">{r.files.slice(0, 3).map((f) => f.split("/").at(-1)).join(", ")}{r.files.length > 3 ? ` and ${r.files.length - 3} more` : ""}</span><b>See changes</b></button>
        {comments > 0 && <p class="small faint">{comments === 1 ? "1 open comment" : comments + " open comments"} in the changes</p>}
        {(review?.decisions ?? []).map((d) => <Verdict key={d.by.id} d={d} face={face} />)}
        {r.no === newest && card.state !== "done" && card.state !== "cancelled" && !card.flow?.active && !review?.decisions.some((d) => d.by.id === YOU) && <VerdictForm card={card.id} revision={r.no} comments={comments} call={call} onDone={onChange} />}
      </div>}
    </li>;
  })}</ol>;
}

export function ChannelReview({ detail, revision, workspaces, call, face, onChange, onPick, onClose }: {
  detail: CardDetail; face: Face; onPick: (no: number) => void; revision: number; workspaces: ChannelWorkspace[]; call: FlowCall; onChange: (r: CardDetail) => void; onClose: () => void;
}) {
  const card = detail.card, record = card.flow!.revisions!.find((r) => r.no === revision)!, cancelled = card.state === "cancelled";
  const review = card.flow?.reviews?.[revision], threads = review?.comments ?? [];
  const [patch, setPatch] = useState<string>(), [file, pick] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false);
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
  const all = card.flow!.revisions!, latest = all.at(-1)!.no, earlier = card.flow?.reviews?.[revision - 1], asked = (earlier?.decisions ?? []).filter((d) => !d.pass), left = openOf(earlier?.comments);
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
  return <Sheet title={"#" + card.id + " · " + card.title} onClose={onClose} large big scrollable className="sheet-channel-review">
    <div class="stack">
      {all.length > 1 && <Segmented label="Revision" value={String(revision)} options={all.slice(-6).map((r) => [String(r.no), "Revision " + r.no])} onChange={(v) => onPick(Number(v))} />}
      {(asked.length > 0 || left.length > 0) && <section class="round-asked"><h3>What had to change since revision {revision - 1}</h3>
        {asked.map((d) => <Verdict key={d.by.id} d={d} face={face} />)}
        {left.map((c) => <p key={c.id} class="small"><b>{c.by.name}</b> on {c.file}, line {c.line}: {c.text}</p>)}
      </section>}
      {cancelled && <Notice>The card was cancelled. This revision and its discussion are still here to read.</Notice>}
      <div class="round-text"><Markdown text={record.summary} /></div>
      <p class="faint small">{record.by.name} · {record.name} · {record.device}{record.thread && <> · <a href={href(["c", record.dev, record.ws, record.thread])}>Open worker chat</a></>}</p>
      {error && <Notice tone="warn">{error}</Notice>}
      {patch === undefined && !error && <Spinner />}
      {patch !== undefined && (selected ? <div class="channel-diff">
        <FileList files={files} active={selected.path} onPick={pick} comments={inline} />
        <div class="channel-diff-file">
          <h3>{selected.path}</h3>
          <PatchDiff file={selected} comments={inline.filter((c) => c.file === selected.path)} canComment={!cancelled} canEdit={false} layout="unified" wrap={false} droppedHunks={[]} onHunkDecision={() => {}}
            onAdd={async (file, line, side, text) => { await act({ action: "comment", card: card.id, revision, file, line, side, text }); }} />
        </div>
      </div> : <Empty icon="file" title="No text diff for this revision" />)}
      {threads.length > 0 && <section class="stack">
        <h3>Comments</h3>
        {threads.filter((c) => !c.parent).map((c) => <article key={c.id} class="channel-comment">
          <p class="small"><b>{c.by.name}</b> · <button type="button" class="link-btn" onClick={() => pick(c.file ?? "")}>{c.file}, line {c.line}</button>{c.resolved ? " · Resolved" : ""}</p>
          <p>{c.text}</p>
          {threads.filter((r) => r.parent === c.id).map((r) => <p key={r.id} class="channel-reply"><b>{r.by.name}</b> {r.text}</p>)}
          {!cancelled && <div class="board-acts">
            <Button sm ghost onClick={() => { setReplyTo(c.id); setReply(""); }}>Reply</Button>
            <Button sm ghost onClick={() => void act({ action: "resolve", card: card.id, revision, comment: c.id, resolved: !c.resolved }).catch(() => {})}>{c.resolved ? "Reopen" : "Resolve"}</Button>
          </div>}
          {!cancelled && replyTo === c.id && <form class="stack" onSubmit={(e) => { e.preventDefault(); if (reply.trim()) void act({ action: "comment", card: card.id, revision, parent: c.id, text: reply }).then(() => setReplyTo(""), () => {}); }}>
            <textarea rows={2} maxLength={2000} value={reply} aria-label="Reply" onInput={(e) => setReply(e.currentTarget.value)} />
            <Button sm type="submit" disabled={!reply.trim()}>Post reply</Button>
          </form>}
        </article>)}
      </section>}
      {(review?.decisions ?? []).map((d) => <Verdict key={d.by.id} d={d} face={face} />)}
      {revision !== latest ? <Notice action={<Button sm onClick={() => onPick(latest)}>Open revision {latest}</Button>}>There is a newer revision.</Notice>
        : card.state !== "done" && card.state !== "cancelled" && <VerdictForm card={card.id} revision={revision} comments={openOf(threads).length} call={call} onDone={onChange} />}
      {destinations.length > 0 && <Disclosure title="Bring it into another workspace"><div class="board-acts">
        <Select label="Share to workspace" value={target} options={destinations.map((w) => ({ value: w.dev + "/" + w.ws, label: w.name + " · " + w.device }))} onChange={setTarget} />
        <Button sm disabled={busy || !target} onClick={() => void share()}>Share patch</Button>
        <Button sm disabled={busy || !target} title="Uses a temporary branch on the shared Git remote" onClick={() => void share("branch")}>Share commits via Git</Button>
      </div>{transfer && <p class="small" role="status">{transfer}</p>}</Disclosure>}
    </div>
  </Sheet>;
}
