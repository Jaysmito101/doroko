import { useRef, useState } from "preact/hooks";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { rpc, toast, useLoad } from "./api.ts";
import { type Route, closeLayer, go, href, up } from "./router.ts";
import { useSwipeBack } from "./gestures.ts";
import { useFlag } from "./prefs.ts";
import { type AgentInfo, useAgentChoice } from "./chat/picker.tsx";
import { ImportSheet } from "./chat/nativeimport.tsx";
import { NewChat, ThreadPane } from "./chat/pane.tsx";
import { forgetConversation, setResolved } from "./chat/thread.tsx";
import { SideResizer } from "./chat/sideresize.tsx";
import { ThreadList } from "./chat/threadlist.tsx";
import { ContinuousPanel, WorkspaceNotesSheet } from "./continuous.tsx";
import { ContinuousPatchPage } from "./patchreview.tsx";
import { BarHeader, Button, Empty, ErrorBox, IconButton, Notice, Segmented, Spinner } from "./ui.tsx";

const isChatMissing = (m: string) => /invalid request|unknown method/i.test(m);
const agentModes: ["chat" | "continuous", string][] = [["chat", "Chat"], ["continuous", "Continuous"]];

/**
 * Only one agent runs on a device at a time. When something else holds it, say what, and link to it so it can be
 * paused or stopped there (it may be in another workspace).
 */
function BusyLink({ devId, wsId, active }: { devId: string; wsId: string; active: { mode: string; ws: string } }) {
  const tab = active.mode === "chat" ? "chat" : active.mode === "continuous development" ? "continuous" : "";
  const where = active.ws === wsId ? "" : " in another workspace";
  const text = `Agent busy: ${active.mode}${where}`;
  if (!tab || !active.ws) return <span class="faint xs agent-busy">{text}</span>;
  return <a class="xs agent-busy" href={href(["d", devId, "w", active.ws, "agent", tab])} title="Open it to pause or stop it">{text} · View</a>;
}

/**
 * The Agent tab: conversations with agents, and continuous development. `root` and `wsName` describe the workspace.
 * The chat itself: chat/pane.tsx (one conversation, a new one), chat/thread.tsx (following it), chat/message.tsx and chat/steps.tsx (how it is
 * drawn), chat/activity.ts (what the agent's steps mean), chat/composer.tsx (the message box).
 */
export function AgentPanel({ devId, wsId, root, wsName, base, route }: { devId: string; wsId: string; root?: string; wsName?: string; base: string[]; route: Route }) {
  const agents = useLoad(() => rpc<AgentInfo[]>(devId, "agents.detect"), [devId]);
  const threads = useLoad(() => rpc<ThreadSummary[]>(devId, "chat.threads", { ws: wsId }), [devId, wsId], 4000,
    (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev === "chat");
  const [deleting, setDeleting] = useState("");
  const mode = route.parts[5] === "continuous" ? "continuous" : "chat";
  const reviewingPatch = mode === "continuous" && route.parts[6] === "patch";
  const [notesOpen, setNotesOpen] = useState(false), [importing, setImporting] = useState(false);
  const [side, setSide] = useFlag("chat-side", true);
  // what holds the device's one agent: re-read when a chat or continuous run here changes, and when you switch modes
  const active = useLoad<{ mode: string; ws: string } | null>(() => rpc(devId, "agent.status", { ws: wsId }), [devId, wsId, mode], 5000,
    (e) => e.t === "changed" && e.dev === devId && (e.ev === "chat" || e.ev === "continuous"));

  const installed = (agents.data ?? []).filter((a) => a.installed && a.sessions !== false);
  const choice = useAgentChoice(devId, installed);
  const current = route.q.get("t") ?? "";
  const fresh = route.q.get("new") === "1";
  const name = (id: string) => agents.data?.find((a) => a.id === id)?.name ?? id;
  const agentPath = [...base, "agent", mode];
  const here = (q: Record<string, string>) => go(agentPath, q);
  const changeMode = (next: "chat" | "continuous") => go([...base, "agent", next], Object.fromEntries(route.q.entries()));

  const remove = async (t: ThreadSummary) => {
    if (!confirm(`Delete “${t.title}”? The conversation is removed from this device and cannot be recovered.`)) return;
    setDeleting(t.id);
    try { await rpc(devId, "chat.delete", { thread: t.id }); forgetConversation(devId, t.id); if (t.id === current) go(agentPath); threads.reload(); }
    catch (e) { toast((e as Error).message, true); }
    setDeleting("");
  };

  const rename = async (t: ThreadSummary) => {
    const title = prompt("Rename this conversation", t.title)?.trim();
    if (!title || title === t.title) return;
    try { await rpc(devId, "chat.rename", { thread: t.id, title: title.slice(0, 80) }); threads.reload(); } catch (e) { toast((e as Error).message, true); }
  };

  if (agents.loading && !agents.data) return <Spinner />;
  if (agents.error) return <ErrorBox msg={agents.error} retry={agents.reload} />;
  if (!installed.length) return (
    <div class="pad"><Empty icon="agent" title="No supported agent detected">Claude Code, Codex, opencode and Antigravity CLI were not found on this device.</Empty></div>
  );
  if (mode === "chat" && threads.error && isChatMissing(threads.error)) return (
    <div class="pad"><Notice tone="warn">This device runs an older daemon without the new agent chat. Update it (<span class="mono">doroko update</span> on the device) to use it.</Notice></div>
  );

  const showMain = !!current || fresh || (threads.data?.length === 0);
  const view = useRef<HTMLDivElement>(null);
  useSwipeBack(view, showMain && !!installed.length && !!threads.data?.length, { page: () => up(agentPath), layer: () => closeLayer("side") });
  const selectedMode = mode === "chat" ? "chat" : "continuous development";
  const modes = <div class="agent-modebar">
    <Segmented value={mode} options={agentModes} onChange={changeMode} label="Agent mode" />
    <div class="agent-mode-actions">
      {active.data && active.data.mode !== selectedMode && <BusyLink devId={devId} wsId={wsId} active={active.data} />}
      <Button sm ghost onClick={() => setNotesOpen(true)} title="Notes every agent in this workspace is given">Notes</Button>
    </div>
  </div>;
  const sideToggle = <IconButton icon="sidebar" class="side-toggle" label={side ? "Hide conversations" : "Show conversations"} aria-pressed={side} onClick={() => setSide(!side)} />;
  return (
    <div class={"agentpanel" + (reviewingPatch ? " agentpanel-review" : "")}>
      {mode === "continuous" ? reviewingPatch
        ? <ContinuousPatchPage devId={devId} wsId={wsId} base={agentPath} route={route} taskId={route.parts[7] ?? ""} proposalId={route.parts[8] ?? ""} />
        : <>{modes}<ContinuousPanel devId={devId} wsId={wsId} installed={installed} base={agentPath} /></> : (
        <div ref={view} class={"agentview" + (showMain ? " has-main" : "") + (side ? "" : " no-side")}>
          <aside class="agent-side" aria-label="Conversations">
            {modes}
            <div class="agent-side-list">
              <Button block icon="plus" class="new-chat" aria-current={fresh ? "page" : undefined} onClick={() => here({ new: "1" })}>New chat</Button>
              {installed.some((a) => a.id === "claude-code") && <Button block ghost sm icon="download" class="import-chat" onClick={() => setImporting(true)}>Import from Claude Code</Button>}
              {threads.loading && !threads.data ? <Spinner /> : (
                <ThreadList threads={threads.data ?? []} agentName={name} current={current} busyId={deleting}
                  hrefFor={(id) => href(agentPath, { t: id })} onDelete={remove} onRename={rename}
                  onResolve={(t, v) => void setResolved(devId, t, v).then(threads.reload)} />
              )}
            </div>
            <SideResizer />
          </aside>
          <section class="agent-main">
            {current
              ? <ThreadPane key={current} {...{ devId, wsId, root, base: agentPath, threadId: current, installed, sideToggle, onChanged: threads.reload, onDelete: remove, onRename: rename }} />
              : <NewChat {...{ devId, wsId, wsName, base: agentPath, installed, choice, onSent: threads.reload }} head={<>
                {!threads.data?.length && <div class="narrow-only">{modes}</div>}
                <BarHeader class="chat-head bare">{!!threads.data?.length && <IconButton icon="chevron-left" label="Back to conversations" class="chat-back" onClick={() => up(agentPath)} />}{sideToggle}<b class="bare-title">New chat</b></BarHeader>
              </>} />}
          </section>
        </div>
      )}
      {importing && <ImportSheet devId={devId} wsId={wsId} onClose={() => setImporting(false)} onOpen={(t) => { setImporting(false); threads.reload(); here({ t }); }} />}
      {notesOpen && <WorkspaceNotesSheet devId={devId} wsId={wsId} onClose={() => setNotesOpen(false)} />}
    </div>
  );
}
