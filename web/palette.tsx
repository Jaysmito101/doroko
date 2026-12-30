import { useEffect, useRef, useState } from "preact/hooks";
import { api, rpc } from "./api.ts";
import type { Device } from "./devices.tsx";
import { useBackCloses } from "./gestures.ts";
import { Icon } from "./icons.tsx";
import { type Route, href } from "./router.ts";
import { type Target, pushRecent, rankTargets, readRecent } from "./palette.ts";
import { suggestKey } from "./chat/suggest.tsx";

type Ws = { id: string; name: string };

/** Everything that can be reached without typing a path: pages, devices, their workspaces and each workspace's tabs. */
async function loadTargets(): Promise<Target[]> {
  const to = (parts: string[], q?: Record<string, string | undefined>) => href(parts, q);
  const out: Target[] = [
    { id: "chats", label: "Chats", icon: "message", hash: to([]) },
    { id: "devices", label: "Devices", icon: "monitor", hash: to(["devices"]) },
    { id: "calendar", label: "Calendar", icon: "calendar", hash: to(["calendar"]) },
    { id: "learn", label: "Learning", icon: "mentor", hash: to(["learn"]) },
    { id: "personalities", label: "Agents", icon: "smile", hash: to(["personalities"]) },
    { id: "usage", label: "Usage and limits", icon: "gauge", hash: to(["usage"]) },
    { id: "account", label: "Account", icon: "user", hash: to(["account"]) },
  ];
  const r = await api<Device[]>("/api/devices");
  if (!r.ok) return out;
  for (const d of r.data) {
    out.push({ id: "d" + d.id, label: d.name, hint: d.online ? "device" : "device · offline", icon: "monitor", hash: to(["d", d.id]) });
    out.push({ id: "l" + d.id, label: "Daemon log", hint: d.name, icon: "terminal", hash: to(["d", d.id, "logs"]) });
  }
  await Promise.all(r.data.filter((d) => d.online).map(async (d) => {
    try {
      for (const w of await rpc<Ws[]>(d.id, "ws.list")) {
        const hint = `${w.name} · ${d.name}`;
        out.push({ id: `w${d.id}${w.id}`, label: w.name, hint: `workspace · ${d.name}`, icon: "folder", hash: to(["d", d.id, "w", w.id, "files"]) });
        out.push({ id: `f${d.id}${w.id}`, label: "Git", hint, icon: "branch", hash: to(["d", d.id, "w", w.id, "git"]) });
        out.push({ id: `a${d.id}${w.id}`, label: "Agent", hint, icon: "agent", hash: to(["d", d.id, "w", w.id, "agent"]) });
      }
    } catch { /* an unreachable device just has no workspaces here */ }
  }));
  return out;
}

/**
 * Quick switcher (Ctrl/Cmd+K, or the Search button in the navigation): type to jump to a page, a device, a workspace or one of its tabs.
 * Inside a workspace it also finds files and folders by name.
 */
export function Palette({ route, onClose }: { route: Route; onClose: () => void }) {
  const [targets, setTargets] = useState<Target[]>([]);
  const [files, setFiles] = useState<Target[]>([]);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const ul = useRef<HTMLUListElement>(null);
  const [, dev, w, ws] = route.parts as [string, string?, string?, string?];
  const inWs = route.parts[0] === "d" && w === "w" && !!dev && !!ws;

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    input.current?.focus();
    let alive = true;
    void loadTargets().then((t) => { if (alive) setTargets(t); });
    return () => { alive = false; prev?.focus(); };
  }, []);

  useEffect(() => {
    if (!inWs || q.trim().length < 2) { setFiles([]); return; }
    let alive = true;
    const t = setTimeout(async () => {
      try {
        const r = await rpc<{ results: string[] }>(dev!, "fs.find", { ws, q: q.trim(), dirs: true, limit: 30 });
        if (!alive) return;
        setFiles(r.results.slice(0, 30).map((raw): Target => {
          const dir = raw.endsWith("/"), p = dir ? raw.slice(0, -1) : raw, parent = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
          return {
            id: "p" + raw, label: (p.split("/").pop() ?? p) + (dir ? "/" : ""), hint: parent, icon: dir ? "folder" : "file",
            hash: href(["d", dev!, "w", ws!, "files"], dir ? { dir: p } : { view: "file", path: p, dir: parent || undefined }),
          };
        }));
      } catch { if (alive) setFiles([]); }
    }, 150);
    return () => { alive = false; clearTimeout(t); };
  }, [q, inWs, dev, ws]);

  useBackCloses(onClose);
  const recent = q.trim() ? [] : readRecent();
  const items = q.trim() ? [...rankTargets(targets, q), ...files].slice(0, 40) : [...recent, ...targets.filter((t) => !recent.some((r) => r.id === t.id))].slice(0, 40);
  const open = (t: Target | undefined) => { if (!t) return; pushRecent(t); onClose(); location.hash = t.hash; };
  useEffect(() => setActive(0), [q, items.length === 0]);
  useEffect(() => { document.getElementById(`pal-${active}`)?.scrollIntoView({ block: "nearest" }); }, [active]);

  const onKey = (e: KeyboardEvent) => {
    if (suggestKey(e, { count: items.length, active, setActive, pick: () => open(items[active]), close: onClose })) return;
    if (e.key === "Escape") { e.preventDefault(); onClose(); }
  };
  return (
    <div class="backdrop palette-backdrop" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="palette" role="dialog" aria-modal="true" aria-label="Quick switcher">
        <div class="palette-in">
          <Icon name="search" size={18} class="faint" />
          <input ref={input} value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} onKeyDown={onKey} placeholder={inWs ? "Jump to a device, workspace, tab, file or folder" : "Jump to a device, workspace or tab"}
            aria-label="Search" role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={items.length ? `pal-${active}` : undefined} autocomplete="off" autocapitalize="off" spellcheck={false} maxLength={100} />
          <button type="button" class="btn btn-ghost btn-icon palette-x" aria-label="Close" onClick={onClose}><Icon name="x" size={18} /></button>
        </div>
        <ul ref={ul} id="palette-list" role="listbox" aria-label="Results">
          {!q.trim() && recent.length > 0 && <li class="palette-group faint xs" role="presentation">Recent</li>}
          {items.map((t, i) => (
            <li key={t.id} id={`pal-${i}`} role="option" aria-selected={i === active} class={"suggest-opt" + (i === active ? " active" : "")} onPointerDown={(e) => { e.preventDefault(); open(t); }} onPointerMove={() => setActive(i)}>
              <Icon name={t.icon} size={16} class="faint" /><span class="truncate">{t.label}</span>{t.hint && <span class="faint xs truncate suggest-hint">{t.hint}</span>}
            </li>
          ))}
          {items.length === 0 && <li class="suggest-empty faint small">{targets.length ? "Nothing matches." : "Loading…"}</li>}
        </ul>
        <div class="palette-foot faint xs"><span>↑↓ to move</span><span>Enter to open</span><span>Esc to close</span><span>g then f / g / a: Files, Git, Agent</span></div>
      </div>
    </div>
  );
}
