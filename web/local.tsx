import { useEffect, useState } from "preact/hooks";
import { rpc, toast } from "./api.ts";
import { saveWorkspaceFile } from "./lang.ts";
import { href } from "./router.ts";

type Ticket = { id: string; proof: string };
const checks = new Map<string, { until: number; value: Promise<Ticket | null> }>();
async function check(dev: string) {
  const { port, id, hash } = await rpc(dev, "local.probe");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{48}$/.test(id)) return null;
  const response = await fetch("http://127.0.0.1:" + port + "/" + id, {
    credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return null;
  const proof = await response.text();
  if (!/^[a-f0-9]{64}$/.test(proof)) return null;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(proof));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("") === hash ? { id, proof } : null;
}

export function useLocal(dev: string) {
  const [state, set] = useState<{ dev: string; ticket: Ticket | null }>();
  useEffect(() => {
    if (!dev) return;
    let live = true;
    function refresh() {
      if (document.hidden) return;
      let entry = checks.get(dev);
      if (!entry || entry.until <= Date.now()) {
        entry = { until: Date.now() + 45000, value: check(dev).catch(() => null) };
        checks.set(dev, entry);
      }
      void entry.value.then(ticket => { if (live) set({ dev, ticket }); });
    }
    refresh();
    const timer = setInterval(refresh, 15000);
    document.addEventListener("visibilitychange", refresh);
    return () => { live = false; clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [dev]);
  return state?.dev === dev ? state.ticket : null;
}

export function LocalBadge({ dev }: { dev: string }) {
  return useLocal(dev) ? <span class="local-badge">This machine</span> : null;
}

export function Preview({ dev, url }: { dev: string; url: string }) {
  const local = useLocal(dev);
  const direct = local && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(url);
  return <a class="preview-chip" href={direct ? url : href(["browser"], { dev, url })}
    target={direct ? "_blank" : undefined} rel="noopener noreferrer">
    {direct ? "Open locally" : "Preview"} <span class="mono faint">{url.replace(/^https?:\/\//, "")}</span>
  </a>;
}

// Kept in this dashboard tab only. Never touch the system clipboard or persist file contents.
let clip: { name: string; text?: string; bytes?: Uint8Array } | undefined;
export function LocalBar({ dev, ws, path, line }: { dev: string; ws: string; path: string; line: number }) {
  const ticket = useLocal(dev);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(clip?.name);
  async function run(action: string) {
    try {
      if (action === "copy") {
        const file = await rpc(dev, "fs.clipboard", { ws, path });
        const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
        let text: string | undefined;
        try { if (!bytes.includes(0)) text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { /* binary */ }
        clip = { name: path.split("/").pop()!, text, bytes };
        setName(clip.name);
        toast("Copied to Doroko");
      } else if (action === "paste" && clip) {
        const dest = prompt("Create a file in this workspace from the Doroko clipboard", clip.name);
        if (dest) { await saveWorkspaceFile(dev, ws, dest, clip.bytes?.length ? clip.bytes : clip.text ?? "", { createOnly: true }); toast("Created " + dest); }
      } else if (action === "clear") {
        clip = undefined; setName(undefined);
      } else if (ticket) {
        if (action === "launch" && !confirm("Run " + path + " on this machine? Only run applications you trust.")) return;
        await rpc(dev, "local.action", { ws, ...ticket, action, path: action === "terminal" ? "" : path, line });
      }
    } catch (e) { toast(String(e), true); }
  }
  const button = (action: string, label: string) => <button type="button" onClick={() => void run(action)}>{label}</button>;
  return <div class="local-bar">
    {ticket && <span class="local-badge">This machine</span>}
    {ticket && button("editor", "Open in VS Code")}
    {ticket && button("reveal", "Reveal in folder")}
    {ticket && button("terminal", "Native terminal")}
    {ticket && path && (/\.(png|jpe?g|webp|gif|mp4|mov|webm|mkv|mp3|wav|flac|glb|obj)$/i.test(path) ? button("media", "Open media") : (/\.exe$/i.test(path) || !path.split("/").pop()?.includes(".")) && button("launch", "Launch…"))}
    <button type="button" aria-expanded={open} onClick={() => { setName(clip?.name); setOpen(!open); }}>Doroko clipboard</button>
    {open && <>
      {path && button("copy", "Copy file")}
      <button type="button" onClick={() => {
        const text = prompt("Keep text in this Doroko tab", clip?.text ?? "");
        if (text) { clip = { name: "clipboard.txt", text }; setName(clip.name); }
      }}>Set text</button>
      {name && button("paste", "Paste " + name + " as file…")}
      {name && button("clear", "Clear")}
    </>}
  </div>;
}

export function clipboardText() { return clip?.text; }

export async function droppedPaths(dev: string, ws: string, names: string[]) {
  const paths = [];
  for (const name of names) {
    const { results } = await rpc<{ results: string[] }>(dev, "fs.find", { ws, q: name, dirs: true, limit: 30 });
    const matches = results.filter(p => p.replace(/\/$/, "").split("/").pop() === name);
    if (!matches.length) throw new Error("No workspace match for " + name);
    const path = matches.length === 1 ? matches[0]! : prompt("Choose a workspace path\n" + matches.join("\n"), matches[0]);
    if (!path || !matches.includes(path)) return "";
    paths.push("@" + path);
  }
  return paths.join(" ");
}
