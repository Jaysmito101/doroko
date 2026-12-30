import { useEffect, useState } from "preact/hooks";
import { rpc, toast } from "./api.ts";
import { saveWorkspaceFile } from "./savefile.ts";
import { Menu } from "./menu.tsx";
import { href } from "./router.ts";
import { matchesProof } from "./local-proof.ts";

type Ticket = { id: string; proof: string };
type Challenge = { url: string; id: string; hash: string; until: number };
type Result = { ticket: Ticket; challenge?: never } | { challenge: Challenge; ticket?: never };
const checks = new Map<string, { until: number; value: Promise<Result | null> }>();
async function check(dev: string): Promise<Result | null> {
  const until = Date.now() + 80000; // Leave a margin before the daemon's 90 second expiry.
  const { port, id, hash } = await rpc(dev, "local.probe");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{48}$/.test(id) || !/^[a-f0-9]{64}$/.test(hash)) return null;
  const base = "http://127.0.0.1:" + port;
  const response = await fetch(base + "/" + id, {
    credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000),
    targetAddressSpace: "loopback",
  } as RequestInit).catch(() => null);
  if (!response) return { challenge: { url: base + "/verify/" + id, id, hash, until } };
  if (!response.ok) return null;
  const proof = await response.text();
  return await matchesProof(proof, hash) ? { ticket: { id, proof } } : null;
}

function useLocalCheck(dev: string) {
  const [state, set] = useState<{ dev: string; result: Result | null }>();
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
      void entry.value.then(result => { if (live && checks.get(dev) === entry) set({ dev, result }); });
    }
    refresh();
    const timer = setInterval(refresh, 15000);
    document.addEventListener("visibilitychange", refresh);
    document.addEventListener("doroko:local", refresh);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      document.removeEventListener("doroko:local", refresh);
    };
  }, [dev]);
  return state?.dev === dev ? state.result : null;
}

export function useLocal(dev: string) {
  return useLocalCheck(dev)?.ticket ?? null;
}

/** Wait for the verification page, opened in another tab, to hand over its proof. */
function listenLocal(dev: string, { id, hash, until }: Challenge) {
  const channel = new BroadcastChannel("doroko-local-" + id);
  const timer = setTimeout(() => channel.close(), Math.max(0, until - Date.now()));
  channel.onmessage = async ({ data }) => {
    if (!await matchesProof(data, hash) || Date.now() >= until) return;
    channel.close();
    clearTimeout(timer);
    checks.set(dev, { until, value: Promise.resolve({ ticket: { id, proof: data } }) });
    document.dispatchEvent(new Event("doroko:local"));
  };
}

function VerifyLocal({ dev, challenge }: { dev: string; challenge: Challenge }) {
  return <a class="btn btn-sm btn-link" href={challenge.url} target="_blank" rel="noopener" referrerPolicy="origin"
    onClick={() => listenLocal(dev, challenge)} title="If Doroko runs here, open its local verification page in a new tab.">Verify this machine</a>;
}

export function LocalBadge({ dev, verify }: { dev: string; verify?: boolean }) {
  const result = useLocalCheck(dev);
  if (result?.ticket) return <span class="local-badge">This machine</span>;
  return verify && result?.challenge ? <VerifyLocal dev={dev} challenge={result.challenge} /> : null;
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
  const result = useLocalCheck(dev);
  const ticket = result?.ticket;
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
    {result?.challenge && <VerifyLocal dev={dev} challenge={result.challenge} />}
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

/** The same controls in a conversation's header, for its workspace. Hidden until this browser may be on the device it runs on. */
export function LocalMenu({ dev, ws }: { dev: string; ws: string }) {
  const result = useLocalCheck(dev), ticket = result?.ticket, challenge = result?.challenge;
  if (!ticket && !challenge) return null;
  const act = (action: string) => () => void rpc(dev, "local.action", { ws, ...ticket!, action, path: "", line: 0 }).catch((e) => toast(String(e), true));
  const verify = () => {
    listenLocal(dev, challenge!);
    // A real link: the verification page checks which site sent you.
    const a = Object.assign(document.createElement("a"), { href: challenge!.url, target: "_blank", rel: "noopener", referrerPolicy: "origin" });
    a.click();
  };
  return <Menu class={"desk-only local-menu" + (ticket ? " on" : "")} icon="monitor" label={ticket ? "This machine: open the workspace here" : "Is this chat's device the machine you are on?"} title="This machine" items={ticket ? [
    { icon: "code", label: "Open in VS Code", onClick: act("editor") },
    { icon: "folder-open", label: "Reveal in folder", onClick: act("reveal") },
    { icon: "terminal", label: "Native terminal", onClick: act("terminal") },
    { icon: "copy", label: "Doroko clipboard", hint: clip ? clip.name : "Empty: set text", onClick: () => {
      const text = prompt("Keep text in this Doroko tab", clip?.text ?? "");
      if (text) { clip = { name: "clipboard.txt", text }; toast("Kept in the Doroko clipboard"); }
    } },
  ] : [{ icon: "check", label: "Verify this machine", hint: "If Doroko runs here: opens a tab to check", onClick: verify }]} />;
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
