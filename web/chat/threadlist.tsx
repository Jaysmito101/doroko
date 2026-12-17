import type { ThreadSummary } from "../../shared/agentchat.ts";
import { ago } from "../api.ts";
import { Icon } from "../icons.tsx";
import { Badge, Empty, IconButton } from "../ui.tsx";

/** Recent conversations: newest first, a pulse on the ones still answering, and a delete on each. */
export function ThreadList({ threads, agentName, current, hrefFor, onDelete, busyId }: {
  threads: ThreadSummary[]; agentName: (id: string) => string; current: string; hrefFor: (id: string) => string; onDelete: (t: ThreadSummary) => void; busyId?: string;
}) {
  if (!threads.length) return <Empty icon="message" title="No conversations yet">Start one below. It stays here so you can come back to it.</Empty>;
  return (
    <ul class="threads" aria-label="Recent conversations">
      {threads.map((t) => (
        <li key={t.id} class={"thread" + (t.id === current ? " sel" : "")}>
          <a class="thread-link" href={hrefFor(t.id)} aria-current={t.id === current ? "true" : undefined}>
            <span class="thread-title truncate">{t.running && <span class="pulse" aria-label="answering" />}{t.title}</span>
            <span class="thread-meta"><Badge>{agentName(t.agent)}</Badge><span class="faint xs">{t.turns} {t.turns === 1 ? "message" : "messages"} · {t.waiting ? <b class="warn-text">needs your answer</b> : t.running ? "answering" : ago(t.updatedAt)}</span></span>
          </a>
          <IconButton icon="trash" label={`Delete “${t.title}”`} disabled={busyId === t.id} onClick={() => onDelete(t)} />
        </li>
      ))}
    </ul>
  );
}

export const NewChatIcon = () => <Icon name="plus" size={16} />;
