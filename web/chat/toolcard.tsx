import { useState } from "preact/hooks";
import { Icon, type IconName } from "../icons.tsx";
import { Spinner } from "../ui.tsx";

/** What kind of thing a tool call is, for its icon. Names differ per agent (Read, read, view, shell, command_execution…). */
export function toolIcon(name: string): IconName {
  const n = name.toLowerCase();
  if (/(grep|glob|search|find|list|ls\b)/.test(n)) return "search";
  if (/(read|view|cat|open)/.test(n)) return "file";
  if (/(bash|shell|command|exec|terminal|run)/.test(n)) return "terminal";
  if (/(edit|write|patch|change|apply|create)/.test(n)) return "pencil";
  if (/(web|fetch|url|http|browse)/.test(n)) return "external";
  return "tool";
}

/** The one argument worth showing on the collapsed row: a path, a pattern, a command… */
export function toolSummary(input: string): string {
  let o: unknown;
  try { o = JSON.parse(input); } catch { return input.split("\n")[0]!.slice(0, 160); }
  if (typeof o === "string") return o.split("\n")[0]!.slice(0, 160);
  if (o && typeof o === "object") {
    const r = o as Record<string, unknown>;
    for (const k of ["file_path", "filePath", "path", "pattern", "command", "cmd", "query", "url", "description", "prompt"]) {
      const v = r[k];
      if (typeof v === "string" && v) return v.split("\n")[0]!.slice(0, 160);
      if (Array.isArray(v) && v.length) return v.join(" ").slice(0, 160);
    }
    const first = Object.values(r).find((v) => typeof v === "string" && v);
    if (typeof first === "string") return first.split("\n")[0]!.slice(0, 160);
  }
  return "";
}

const pretty = (input: string) => { try { return JSON.stringify(JSON.parse(input), null, 2); } catch { return input; } };

/** One tool call: a compact row (icon, name, what it touched, state) that opens to the full input and output. */
export function ToolCard({ name, input, status, output }: { name: string; input: string; status: "running" | "ok" | "error"; output: string }) {
  const [open, setOpen] = useState(false);
  const summary = toolSummary(input);
  return (
    <div class={"tool tool-" + status}>
      <button type="button" class="tool-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="tool-ico"><Icon name={toolIcon(name)} size={14} /></span>
        <span class="tool-name">{name}</span>
        <span class="tool-sum truncate">{summary}</span>
        <span class="tool-state" aria-label={status === "running" ? "running" : status === "ok" ? "done" : "failed"}>
          {status === "running" ? <Spinner /> : status === "ok" ? <Icon name="check" size={14} /> : <Icon name="x" size={14} />}
        </span>
        <Icon name={open ? "chevron-up" : "chevron-down"} size={14} class="faint" />
      </button>
      {open && (
        <div class="tool-body">
          {input && <><div class="eyebrow">Input</div><pre>{pretty(input)}</pre></>}
          {output ? <><div class="eyebrow">{status === "error" ? "Error" : "Output"}</div><pre>{output}</pre></> : status !== "running" && <div class="faint small">No output.</div>}
        </div>
      )}
    </div>
  );
}
