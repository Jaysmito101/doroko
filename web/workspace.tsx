import { LocalBar } from "./local.tsx";
import { useEffect, useRef, useState } from "preact/hooks";
import { AgentPanel } from "./agent.tsx";
import { rpc, toast, useLoad } from "./api.ts";
import { FilesTab } from "./files.tsx";
import { GitTab } from "./git.tsx";
import { type Route, go, href } from "./router.ts";
import { useWatch } from "./live.ts";
import { useFlag, usePageTitle } from "./prefs.ts";
import { Viewer } from "./viewer.tsx";
import { type Run, type Status } from "./wstypes.ts";
import { ErrorBoundary, Header, IconButton, Tabs } from "./ui.tsx";
import { useTopbarBranch } from "./topbar.tsx";

type Ws = { id: string; name: string; path: string; isGit: boolean };
const LEGACY_GIT: Record<string, string> = { changes: "changes", history: "history", branches: "branches" };

/**
 * One workspace: Files (the current state of the project, images included), Git (changes, history, branches, stashes, tags,
 * sync, conflict resolution) and Agent. More tabs can be added to TABS later without touching the rest.
 */
export function WorkspacePage({ devId, wsId, tab: rawTab, route }: { devId: string; wsId: string; tab: string; route: Route }) {
  const base = ["d", devId, "w", wsId];
  // Links from the previous layout (#/…/changes, /history, /branches) land in the Git tab.
  const legacy = LEGACY_GIT[rawTab];
  useEffect(() => { if (legacy) go([...base, "git"], { g: legacy }); }, [rawTab]);
  const tab = legacy ? "git" : rawTab;

  const view = route.q.get("view");
  const ws = useLoad(() => rpc<Ws[]>(devId, "ws.list"), [devId]);
  useWatch(devId, wsId); // the device reports changes in this workspace while it is open
  const st = useLoad(() => rpc<Status>(devId, "git.status", { ws: wsId }), [devId, wsId], 8000, (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev !== "chat");
  const [busy, setBusy] = useState("");
  const me = ws.data?.find((w) => w.id === wsId);
  usePageTitle(me?.name, tab === "git" ? "Git" : tab === "agent" ? "Agent" : "Files");
  const isGit = me ? me.isGit : !st.error?.includes("not a git repository");
  const s = st.data;
  // Keyboard: "/" jumps to the search box, Escape closes the open file / diff / commit (when you are not typing somewhere).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
      if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const box = document.querySelector<HTMLInputElement>("input[type=search]");
        if (box) { e.preventDefault(); box.focus(); box.select(); }
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f" && rawTab === "files") {
        e.preventDefault();
        setHideExplorer(false);
        requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("doroko:files-search")));
      } else if (e.key === "Escape" && !typing && view && !document.querySelector(".sheet, .lightbox")) {
        go([...base, rawTab === "git" || LEGACY_GIT[rawTab] ? "git" : rawTab], rawTab === "files" ? { dir: route.q.get("dir") ?? undefined } : { g: route.q.get("g") ?? undefined });
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [view, rawTab, route.q.toString()]);
  useEffect(() => { document.querySelector(".tab[aria-selected=true]")?.scrollIntoView({ inline: "center", block: "nearest" }); }, [tab]);

  const run: Run = async (label, method, params = {}) => {
    setBusy(label);
    let out: any = null;
    try {
      const r: any = await rpc(devId, method, { ws: wsId, ...params });
      out = r ?? {};
      if (r?.conflicts) {
        toast(`${label}: conflicts need resolving`, true);
        go([...base, "git"], { g: "changes" });
      } else toast(label + " done" + (r?.output ? ": " + String(r.output).split("\n")[0]!.slice(0, 80) : ""));
    } catch (e) { toast((e as Error).message, true); }
    setBusy("");
    st.reload();
    return out;
  };

  const TABS: [string, string][] = [["files", "Files"], ...(isGit ? [["git", "Git"] as [string, string]] : []), ["agent", "Agent"]];
  const agentMode = route.parts[5] === "continuous" ? "continuous" : "chat";
  const tabs = TABS.map(([id, label]) => ({ id, label, href: href([...base, id, ...(id === "agent" ? [agentMode] : [])]), count: id === "git" ? s?.entries.length : undefined }));
  const sub = s && isGit ? `${s.branch === "(detached)" ? "detached @ " + s.oid.slice(0, 7) : s.branch}${s.upstream ? ` · ↑${s.ahead} ↓${s.behind}` : ""}` : me?.path;
  const current = tabs.some((t) => t.id === tab) ? tab : "files";
  useTopbarBranch(s && isGit ? (s.branch === "(detached)" ? "detached @ " + s.oid.slice(0, 7) : s.branch) : undefined);

  const subGit = route.q.get("g");
  const wideGit = current === "git" && !view && ["branches", "stash", "remotes", "submodules", "pulls"].includes(subGit ?? "");
  const [hideExplorer, setHideExplorer] = useFlag("hideExplorer", false);
  const wsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (current !== "files" || !wsRef.current) return;
    try {
      const saved = Number(localStorage.getItem("doroko:ideSideW"));
      if (saved >= 240 && saved <= 520) wsRef.current.style.setProperty("--ide-side", `${saved}px`);
    } catch {}
  }, [current]);

  const startResize = (e: PointerEvent) => {
    if (e.button !== 0 || !wsRef.current) return;
    e.preventDefault();
    const el = wsRef.current;
    const rect = el.getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      const w = Math.max(240, Math.min(520, Math.round(ev.clientX - rect.left)));
      el.style.setProperty("--ide-side", `${w}px`);
    };
    const up = (ev: PointerEvent) => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      const w = Math.max(240, Math.min(520, Math.round(ev.clientX - rect.left)));
      try { localStorage.setItem("doroko:ideSideW", String(w)); } catch {}
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  };

  return (
    <>
      <div class={view ? "m-hide" : ""}>
        <Header title={me?.name ?? "Workspace"} sub={sub} onBack={() => go(["d", devId])}>
          {current === "files" && (
            <IconButton class="desk-only" icon="sidebar" label={hideExplorer ? "Show Explorer" : "Hide Explorer"}
              aria-pressed={hideExplorer} onClick={() => setHideExplorer(!hideExplorer)} />
          )}
        </Header>
        <Tabs items={tabs} current={current} />
      </div>
      <LocalBar dev={devId} ws={wsId} path={view === "file" ? route.q.get("path") || "" : ""} line={Number(route.q.get("line")) || 0} />

      <div ref={wsRef} class={"ws" + (current === "files" ? " ws-ide" : "") + (current === "files" && hideExplorer ? " ws-ide-collapsed" : "") + (current === "agent" ? " single" : view ? " has-view" : wideGit ? " wide" : "")}>
        <section class="pane-list">
          <ErrorBoundary reset={tab}>
            {current === "files" && <FilesTab devId={devId} wsId={wsId} base={base} route={route} status={isGit ? s : null} />}
            {current === "git" && <GitTab devId={devId} wsId={wsId} base={base} route={route} status={s} run={run} busy={busy} loading={st.loading} />}
            {current === "agent" && <AgentPanel devId={devId} wsId={wsId} root={me?.path} wsName={me?.name} base={base} route={route} />}
          </ErrorBoundary>
        </section>
        {current === "files" && <div class="ws-resizer" role="separator" aria-orientation="vertical" aria-label="Resize explorer" onPointerDown={startResize} />}
        {current !== "agent" && (
          <section class="pane-view">
            {view ? <ErrorBoundary reset={route.q.toString()}><Viewer devId={devId} wsId={wsId} base={base} tab={current} route={route} status={s} run={run} busy={busy} reload={st.reload} /></ErrorBoundary>
              : <div class="placeholder">{current === "files" ? "Select a file from the Explorer or Search to view and edit it." : "Select a change or commit to view it here."}</div>}
          </section>
        )}
      </div>
    </>
  );
}
