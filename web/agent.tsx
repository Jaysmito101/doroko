import { useEffect, useRef, useState } from "preact/hooks";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { rpc, toast, useLoad } from "./api.ts";
import { Icon } from "./icons.tsx";
import { type Route, go, href } from "./router.ts";
import { notifyAgentDone, useFocusView } from "./prefs.ts";
import { Composer, type Outgoing } from "./chat/composer.tsx";
import { conversationMarkdown } from "./chat/export.ts";
import { toolSummary } from "./chat/toolcard.tsx";
import { type AgentChoice, type AgentInfo, AgentPicker, useAgentChoice } from "./chat/picker.tsx";
import { Transcript, sendMessage, useThread } from "./chat/thread.tsx";
import { ThreadList } from "./chat/threadlist.tsx";
import { fileSuggester } from "./chat/file-suggester.ts";
import { ContinuousPanel, WorkspaceNotesSheet } from "./continuous.tsx";
import { ContinuousPatchPage } from "./patchreview.tsx";
import { Badge, Button, Card, Empty, ErrorBox, IconButton, Notice, Segmented, Sheet, Spinner } from "./ui.tsx";

/** Put a marker in the browser tab's title until the person comes back to the page. */
function markTitle() {
  if (!/^● /.test(document.title)) document.title = "● " + document.title;
  const clear = () => { if (!document.hidden) { document.title = document.title.replace(/^● /, ""); document.removeEventListener("visibilitychange", clear); } };
  document.addEventListener("visibilitychange", clear);
}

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

export function AgentPanel({ devId, wsId, base, route }: { devId: string; wsId: string; base: string[]; route: Route }) {
  const agents = useLoad(() => rpc<AgentInfo[]>(devId, "agents.detect"), [devId]);
  const threads = useLoad(() => rpc<ThreadSummary[]>(devId, "chat.threads", { ws: wsId }), [devId, wsId], 4000); // a thread starting or finishing is reported by its own pane (onChanged), not per chat hint
  const [deleting, setDeleting] = useState("");
  const mode = route.parts[5] === "continuous" ? "continuous" : "chat";
  const reviewingPatch = mode === "continuous" && route.parts[6] === "patch";
  const [notesOpen, setNotesOpen] = useState(false);
  // what holds the device's one agent: re-read when a chat or continuous run here changes, and when you switch modes
  const active = useLoad<{ mode: string; ws: string } | null>(() => rpc(devId, "agent.status"), [devId, mode], 5000,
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
    try { await rpc(devId, "chat.delete", { thread: t.id }); if (t.id === current) go(agentPath); threads.reload(); }
    catch (e) { toast((e as Error).message, true); }
    setDeleting("");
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
  const selectedMode = mode === "chat" ? "chat" : "continuous development";
  return (
    <div class={"agentpanel" + (reviewingPatch ? " agentpanel-review" : "")}>
      {!reviewingPatch && <div class="agent-modebar">
        <Segmented value={mode} options={agentModes} onChange={changeMode} label="Agent mode" />
        <div class="agent-mode-actions">
          {active.data && active.data.mode !== selectedMode && <BusyLink devId={devId} wsId={wsId} active={active.data} />}
          <Button sm onClick={() => setNotesOpen(true)} title="Notes every agent in this workspace is given">Notes</Button>
        </div>
      </div>}
      {mode === "continuous" ? reviewingPatch
        ? <ContinuousPatchPage devId={devId} wsId={wsId} base={agentPath} route={route} taskId={route.parts[7] ?? ""} proposalId={route.parts[8] ?? ""} />
        : <ContinuousPanel devId={devId} wsId={wsId} installed={installed} base={agentPath} /> : (
        <div class={"agentview" + (showMain ? " has-main" : "")}>
          <aside class="agent-side">
            <div class="agent-side-head">
              <h2 class="eyebrow">Conversations</h2>
              <Button sm primary icon="plus" onClick={() => here({ new: "1" })}>New chat</Button>
            </div>
            {threads.loading && !threads.data ? <Spinner /> : (
              <ThreadList threads={threads.data ?? []} agentName={name} current={current} busyId={deleting}
                hrefFor={(id) => href(agentPath, { t: id })} onDelete={remove} />
            )}
          </aside>
          <section class="agent-main">
            {current
              ? <ThreadPane key={current} {...{ devId, wsId, base: agentPath, threadId: current, installed, onChanged: threads.reload, onDelete: remove, threads: threads.data ?? [] }} />
              : <NewChat {...{ devId, wsId, base: agentPath, installed, choice, onSent: threads.reload }} />}
          </section>
        </div>
      )}
      {notesOpen && <WorkspaceNotesSheet devId={devId} wsId={wsId} onClose={() => setNotesOpen(false)} />}
    </div>
  );
}

/** Shown when the device owner has not enabled agent sessions: it can only be switched on from the device itself. */
function DisabledNotice() {
  return (
    <Notice tone="warn">
      Agent sessions are switched off on this device. Run <span class="mono">doroko agents on</span> in a terminal on the device to enable them
      (and <span class="mono">doroko agents off</span> to turn them off again). This can only be changed from the device itself.
    </Notice>
  );
}

function NewChat({ devId, wsId, base, installed, choice, onSent }: { devId: string; wsId: string; base: string[]; installed: AgentInfo[]; choice: AgentChoice; onSent: () => void }) {
  const caps = installed.find((a) => a.id === choice.sel);
  const off = installed.length > 0 && installed.every((a) => a.enabled === false);
  const send = async (o: Outgoing) => {
    const t = await sendMessage(devId, wsId, o, { agent: choice.sel, ...choice.options });
    if (!t) return false;
    onSent(); go(base, { t: t.id });
    return true;
  };
  return (
    <div class="newchat">
      <div class="newchat-body">
        <div class="newchat-intro">
          <Icon name="agent" size={28} />
          <h2>Ask an agent about this project</h2>
          <p class="faint small">The selected CLI can edit files, run commands and use its tools with full access. Review changes carefully. Tag files with <span class="mention">@</span>, paste or attach screenshots.</p>
        </div>
        {off && <DisabledNotice />}
        <Card><AgentPicker choice={choice} installed={installed} /></Card>
      </div>
      <Composer id={`new-${wsId}`} disabled={off} onSend={send} suggestFiles={fileSuggester(devId, wsId)} allowImages={caps?.images !== false}
        placeholder="Ask about this project…" />
    </div>
  );
}

function ThreadPane({ devId, wsId, base, threadId, installed, onChanged, onDelete, threads }: {
  devId: string; wsId: string; base: string[]; threadId: string; installed: AgentInfo[]; onChanged: () => void; onDelete: (t: ThreadSummary) => void; threads: ThreadSummary[];
}) {
  const { turns, meta, error, refresh } = useThread(devId, wsId, threadId);
  const choice = useAgentChoice(devId, installed, meta?.agent);
  const [setup, setSetup] = useState(false);
  const caps = installed.find((a) => a.id === meta?.agent);
  const running = !!meta?.running;
  const was = useRef(running);
  useEffect(() => {
    if (was.current === running) return;
    const finished = was.current && !running;
    was.current = running; onChanged(); // keep the list's "answering" in step
    if (finished && document.hidden) { markTitle(); notifyAgentDone(document.title.replace(/^● /, "").split(" · ")[0] ?? ""); } // a reply finished while you were elsewhere
  }, [running]);

  const send = async (o: Outgoing) => {
    if (!meta) return false;
    const t = await sendMessage(devId, wsId, o, { agent: meta.agent, thread: threadId, ...choice.options });
    if (!t) return false;
    void refresh(); onChanged();
    return true;
  };
  const stop = async () => { try { await rpc(devId, "chat.stop", { thread: threadId }); void refresh(); } catch (e) { toast((e as Error).message, true); } };
  const steer = async (o: Outgoing) => {
    if (!meta) return false;
    const t = await sendMessage(devId, wsId, o, { agent: meta.agent, thread: threadId, ...choice.options, steer: true });
    if (!t) return false;
    void refresh(); onChanged();
    return true;
  };
  const gone = error && /unknown thread/.test(error);
  const [menu, setMenu] = useState(false);
  useFocusView(); // on a phone an open conversation gets the whole screen; Back returns to the list
  const copyAll = async () => {
    if (!meta) return;
    try { await navigator.clipboard.writeText(conversationMarkdown(meta.title, installed.find((a) => a.id === meta.agent)?.name ?? meta.agent, turns, toolSummary)); toast("Conversation copied"); }
    catch { toast("Could not copy", true); }
  };
  const rename = async () => {
    if (!meta) return;
    const t = prompt("Rename this conversation", meta.title)?.trim();
    if (!t || t === meta.title) return;
    try { await rpc(devId, "chat.rename", { thread: threadId, title: t.slice(0, 80) }); void refresh(); onChanged(); } catch (e) { toast((e as Error).message, true); }
  };
  const del = () => { if (meta) onDelete(threads.find((t) => t.id === threadId) ?? meta); };

  return (
    <div class="chat">
      <header class="chat-head">
        <IconButton icon="chevron-left" label="Back to conversations" class="chat-back" onClick={() => go(base)} />
        <div class="chat-title">
          <b class="truncate">{meta?.title ?? "…"}</b>
          <span class="faint xs truncate">{meta ? installed.find((a) => a.id === meta.agent)?.name ?? meta.agent : ""}{meta?.model ? ` · ${meta.model}` : ""}</span>
        </div>
        {running && (meta?.waiting ? <Badge tone="warn">needs your answer</Badge> : <Badge tone="accent">answering</Badge>)}
        {meta && turns.length > 0 && <IconButton icon="copy" class="desk-only" label="Copy conversation as markdown" onClick={() => void copyAll()} />}
        {meta && <IconButton icon="pencil" class="desk-only" label="Rename conversation" onClick={() => void rename()} />}
        {meta && <IconButton icon="trash" class="desk-only" label="Delete conversation" onClick={del} />}
        {meta && <IconButton icon="more" class="phone-only" label="Conversation options" onClick={() => setMenu(true)} />}
      </header>
      {menu && meta && <Sheet title="Conversation" onClose={() => setMenu(false)}>
        <div class="menu-list">
          <button type="button" class="menu-item" onClick={() => { setMenu(false); setSetup(true); }}><Icon name="settings" size={16} /><span>Model for the next message<small class="faint">{choice.modelId ? choice.label : "Default model"}</small></span></button>
          {turns.length > 0 && <button type="button" class="menu-item" onClick={() => { setMenu(false); void copyAll(); }}><Icon name="copy" size={16} /><span>Copy conversation as markdown</span></button>}
          <button type="button" class="menu-item" onClick={() => { setMenu(false); void rename(); }}><Icon name="pencil" size={16} /><span>Rename</span></button>
          <button type="button" class="menu-item danger" onClick={() => { setMenu(false); del(); }}><Icon name="trash" size={16} /><span>Delete conversation</span></button>
        </div>
      </Sheet>}
      {gone ? <div class="pad"><Empty icon="message" title="This conversation is gone">It was deleted.</Empty></div> : (
        <>
          {error && !gone && <div class="pad"><ErrorBox msg={error} retry={refresh} /></div>}
          {!meta && !error ? <Spinner /> : <Transcript turns={turns} devId={devId} wsId={wsId} threadId={threadId} onRetry={(t) => { void send({ text: t.prompt, images: [], mentions: (t.prompt.match(/(?:^|\s)@([^\s@]+)/g) ?? []).map((m) => m.trim().slice(1)) }); }} />}
          <Composer id={threadId} onSend={send} onStop={stop} onSteer={steer} running={running} disabled={!meta} suggestFiles={fileSuggester(devId, wsId)} allowImages={caps?.images !== false}
            placeholder={running ? "Steer the agent: it stops and follows this message…" : "Reply…"}
            tools={<button type="button" class="btn btn-ghost btn-sm chat-model desk-only" onClick={() => setSetup(true)} title="Change the model for the next message"><Icon name="settings" size={14} /><span class="truncate">{choice.modelId ? choice.label : "default model"}</span></button>} />
        </>
      )}
      {setup && <Sheet title="Model for the next message" onClose={() => setSetup(false)}>
        <AgentPicker choice={choice} installed={installed} lockAgent />
        <Button block primary onClick={() => setSetup(false)}>Done</Button>
      </Sheet>}
    </div>
  );
}
