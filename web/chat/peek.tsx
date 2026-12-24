import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { rpc } from "../api.ts";
import { Icon } from "../icons.tsx";
import { IconButton, Spinner } from "../ui.tsx";
import { renderTokens } from "./highlight.tsx";
import { syntax } from "./syntax.ts";
import { type Place, fileHref } from "./message.tsx";

const MAX_LINES = 5000;
type Read = { binary: boolean; truncated?: boolean; content: string; size: number };

/**
 * A file beside the conversation (wide screens): what a link in the chat points at, without leaving it. Read through the same
 * policy-checked fs.read as the file viewer (no secrets, nothing outside the workspace); the full viewer is one click away.
 */
export function FilePeek({ at, path, line, onClose }: { at: Place; path: string; line?: number; onClose: () => void }) {
  const [r, setR] = useState<Read | null>(null), [err, setErr] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    setR(null); setErr("");
    rpc<Read>(at.devId, "fs.read", { ws: at.wsId, path }).then((x) => { if (alive) setR(x); }, (e) => { if (alive) setErr((e as Error).message); });
    return () => { alive = false; };
  }, [at.devId, at.wsId, path]);
  useEffect(() => { if (r && line) box.current?.querySelector(`[data-n="${line}"]`)?.scrollIntoView({ block: "center" }); }, [r, line]);
  const lines = useMemo(() => r && !r.binary ? r.content.replace(/\n$/, "").split("\n") : [], [r]);
  const rows = useMemo(() => syntax(lines.slice(0, MAX_LINES).join("\n"), path), [lines, path]);
  return (
    <aside class="peek" aria-label={`File ${path}`}>
      <div class="peek-head">
        <Icon name="file" size={14} />
        <span class="mono truncate" title={path}>{path}{line ? `:${line}` : ""}</span>
        <a class="btn btn-ghost btn-sm" href={fileHref(at, path, line)}>Open</a>
        <IconButton icon="x" label="Close" onClick={onClose} />
      </div>
      <div class="peek-body" ref={box}>
        {err ? <p class="pad small err-text">{err}</p>
          : !r ? <Spinner />
          : r.binary ? <p class="pad small faint">A binary file; open it in the file viewer.</p>
          : <pre class="peek-code">{rows.map((row, i) => (
            <div key={i} data-n={i + 1} class={"pk-l" + (line === i + 1 ? " hit" : "")}><span class="pk-n" aria-hidden="true">{i + 1}</span><span>{renderTokens(row)}</span></div>
          ))}</pre>}
        {r && (r.truncated || lines.length > MAX_LINES) && <p class="pad faint xs">Only the start of this file is shown; open it for the rest.</p>}
      </div>
    </aside>
  );
}

/** A link in the chat to a file in this conversation's workspace: its path and line, or null for any other link. */
export function peekTarget(a: HTMLAnchorElement, at: Place): { path: string; line?: number } | null {
  const h = a.getAttribute("href") ?? "";
  const prefix = `#/d/${at.devId}/w/${at.wsId}/files?`;
  if (!h.startsWith(prefix)) return null;
  const q = new URLSearchParams(h.slice(prefix.length));
  const path = q.get("path"), line = Number(q.get("line")) || undefined;
  return q.get("view") === "file" && path ? { path, line } : null;
}
