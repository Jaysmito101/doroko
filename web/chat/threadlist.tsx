import { useState } from "preact/hooks";
import type { ThreadSummary } from "../../shared/agentchat.ts";
import { Icon } from "../icons.tsx";
import { Menu } from "../menu.tsx";
import { Empty } from "../ui.tsx";
import { RESOLVED, asking, busy, groupThreads, movedAt, shortWhen } from "./threads.ts";

/** Two letters on a tint: which agent this is, at a glance, without borrowing anyone's logo. */
const MARK: Record<string, string> = { "claude-code": "CC", codex: "CX", opencode: "OC", antigravity: "AG" };
export const AgentMark = ({ agent, name }: { agent: string; name: string }) =>
  <span class={`mark mark-${MARK[agent] ? agent : "other"}`} title={name} aria-hidden="true">{MARK[agent] ?? name.slice(0, 2).toUpperCase()}</span>;

/** A conversation's agent, with a book on it in Mentor Mode and a dot while it works or waits for you. */
export const ThreadMark = ({ t, name }: { t: ThreadSummary; name: string }) => <span class="thread-mark">
  <AgentMark agent={t.agent} name={name} />
  {t.mentor && <span class="mentor-mark" role="img" title="Mentor Mode" aria-label="Mentor Mode"><Icon name="mentor" size={10} /></span>}
  {busy(t) && <i class={"live" + (asking(t) ? " needs-you" : "")} />}
</span>;

/** The conversations: what runs or needs you first, then by day. A search box appears once there are enough to lose one in. */
export function ThreadList({ threads, agentName, current, hrefFor, onRename, onResolve, onDelete, busyId }: {
  threads: ThreadSummary[]; agentName: (id: string) => string; current: string; hrefFor: (id: string) => string;
  onRename: (t: ThreadSummary) => void; onResolve: (t: ThreadSummary, resolved: boolean) => void; onDelete: (t: ThreadSummary) => void; busyId?: string;
}) {
  const [q, setQ] = useState(""), [showResolved, setShowResolved] = useState(false);
  if (!threads.length) return <Empty icon="message" title="No conversations yet">Start one and it stays here, so you can come back to it.</Empty>;
  const groups = groupThreads(threads.filter((t) => !t.branch), q); // side threads live inside their conversation
  return (
    <>
      {threads.length > 5 && <div class="thread-search"><Icon name="search" size={14} /><input type="search" value={q} placeholder="Search conversations" aria-label="Search conversations" onInput={(e) => setQ(e.currentTarget.value)} /></div>}
      {!groups.length && <p class="pad faint small center">Nothing matches “{q}”.</p>}
      {groups.map(([title, list]) => (
        <section key={title}>
          <h3 class="thread-day">{title === RESOLVED && !q
            ? <button type="button" class="thread-fold" aria-expanded={showResolved} onClick={() => setShowResolved(!showResolved)}><Icon name={showResolved ? "chevron-down" : "chevron-right"} size={12} />{title} ({list.length})</button>
            : title}</h3>
          {(title !== RESOLVED || q || showResolved) && <ul class="threads">
            {list.map((t) => (
              <li key={t.id} class={"thread" + (t.id === current ? " sel" : "") + (busyId === t.id ? " going" : "")}>
                <a class="thread-link" href={hrefFor(t.id)} aria-current={t.id === current ? "true" : undefined}>
                  <ThreadMark t={t} name={agentName(t.agent)} />
                  <span class="thread-main">
                    <span class="thread-top"><span class="thread-title truncate">{t.title}</span><time class="thread-when" dateTime={new Date(movedAt(t)).toISOString()}>{shortWhen(movedAt(t))}</time></span>
                    <span class="thread-sub truncate">{t.waiting ? <b class="warn-text">Needs your answer</b> : t.running ? <b class="live-text">Working…</b> : t.threads?.some((k) => k.waiting) ? <b class="warn-text">A thread needs your answer</b> : t.threads?.some((k) => k.running) ? <b class="live-text">A thread is working…</b> : t.handedOver ? `Moved to ${t.handedOver.device}` : t.limitWait ? <b class="live-text">{t.limitWait.kind === "busy" ? "Waiting for an agent slot" : "Waiting for usage reset"}</b> : t.last === "error" ? <span class="err-text">Ended with an error</span> : t.preview || agentName(t.agent)}</span>
                  </span>
                </a>
                <Menu class="thread-menu" label={`Options for ${t.title}`} title={t.title} items={[
                  { icon: "pencil", label: "Rename", onClick: () => onRename(t) },
                  !busy(t) && { icon: t.resolved ? "undo" : "check", label: t.resolved ? "Reopen" : "Resolve", onClick: () => onResolve(t, !t.resolved) },
                  { icon: "trash", label: "Delete", danger: true, onClick: () => onDelete(t) },
                ]} />
              </li>
            ))}
          </ul>}
        </section>
      ))}
    </>
  );
}
