import type { Block } from "../../shared/agentchat.ts";
import { toolField, toolSummary } from "../../shared/transcript.ts";

/**
 * What an agent did, in words. Every CLI names its tools differently (Read, read, view, shell, command_execution…); this turns a tool call into
 * a kind, a sentence and the files it touched, and decides what of a reply is "work" (folded once it is done) and what is the answer.
 * Pure: the components in steps.tsx and message.tsx only draw what this returns.
 */
export type Step = Extract<Block, { k: "tool" }>;
export type Kind = "read" | "search" | "edit" | "run" | "web" | "plan" | "agent" | "tool";

export function kindOf(name: string): Kind {
  if (/^mcp__/i.test(name)) return "tool"; // someone's own tool: its name promises nothing
  const n = name.toLowerCase();
  if (/todo|update_plan|^plan$/.test(n)) return "plan";
  if (/^(task|agent)$|subagent|spawn_agent/.test(n)) return "agent";
  if (/web|fetch|https?|url|browse/.test(n)) return "web";
  if (/edit|write|patch|replace|file_change|create_file|delete_file/.test(n)) return "edit";
  if (/bash|shell|command|exec|terminal|^run/.test(n)) return "run";
  if (/grep|glob|search|find|^ls$|^list/.test(n)) return "search";
  if (/read|view|^cat$|open_file/.test(n)) return "read";
  return "tool";
}

/** A path as seen from the workspace: forward slashes, without the workspace's own folder. */
export function relative(path: string, root = ""): string {
  const p = path.replace(/\\/g, "/"), r = root.replace(/\\/g, "/").replace(/\/+$/, "");
  return r && p.toLowerCase().startsWith(r.toLowerCase() + "/") ? p.slice(r.length + 1) : p;
}

/** The command itself, without the shell some CLIs wrap around it. */
export function bareCommand(cmd: string): string {
  const m = /^\s*(?:"[^"]*(?:pwsh|powershell)(?:\.exe)?"|\S*(?:pwsh|powershell)(?:\.exe)?|(?:\/\S*\/)?(?:ba|z)?sh)\s+(?:-NoProfile\s+)?(?:-l?c|-Command)\s+([\s\S]+)$/i.exec(cmd);
  const c = (m?.[1] ?? cmd).trim();
  return m && /^(['"])[\s\S]*\1$/.test(c) ? c.slice(1, -1) : c;
}

/** Files a call changed or read. */
export function filesOf(s: Pick<Step, "input">, root = ""): string[] {
  const one = toolField(s.input, ["file_path", "filePath", "path", "target_file", "notebook_path"]);
  if (one) return [relative(one, root)];
  try { // a patch over several files: {"changes": [{"path": …}]}
    const c = (JSON.parse(s.input) as { changes?: unknown })?.changes;
    const paths = Array.isArray(c) ? c.map((x) => (x as { path?: unknown })?.path) : c && typeof c === "object" ? Object.keys(c) : [];
    return paths.filter((p): p is string => typeof p === "string" && !!p).map((p) => relative(p, root));
  } catch { return []; }
}

export type Described = { kind: Kind; /** "Read" / "Reading" */ verb: string; /** What it acted on, shortened. */ target: string; /** The whole of it. */ full: string; mono: boolean };
const VERB: Record<Exclude<Kind, "tool">, [string, string]> = {
  read: ["Read", "Reading"], search: ["Searched", "Searching"], edit: ["Edited", "Editing"], run: ["Ran", "Running"], web: ["Fetched", "Fetching"], plan: ["Updated the plan", "Updating the plan"], agent: ["Delegated", "Delegating"],
};

export function describe(s: Step, root = ""): Described {
  const kind = kindOf(s.name), live = s.status === "running" ? 1 : 0;
  if (kind === "tool") {
    const m = /^mcp__(.+?)__(.+)$/i.exec(s.name), words = (m ? m[2]! : s.name).replace(/^doroko_/, "").replace(/[_-]+/g, " ");
    const full = toolSummary(s.input);
    return { kind, verb: words.charAt(0).toUpperCase() + words.slice(1), target: full, full: m ? `${m[1]}: ${full}` : full, mono: false };
  }
  let verb = VERB[kind][live]!;
  if (kind === "plan") return { kind, verb, target: "", full: "", mono: false };
  if (kind === "read" || kind === "edit") {
    const files = filesOf(s, root);
    if (kind === "edit" && /^(write|create_file)$/i.test(s.name)) verb = live ? "Writing" : "Wrote";
    if (files.length) return { kind, verb, target: files.length > 1 ? `${files.length} files` : files[0]!, full: files.join("\n"), mono: files.length === 1 };
  }
  if (kind === "run") { const full = bareCommand(toolField(s.input, ["command", "cmd", "script"]) || toolSummary(s.input)); return { kind, verb, target: full.split("\n")[0]!, full, mono: true }; }
  if (kind === "search") { const full = toolField(s.input, ["pattern", "query", "q"]) || relative(toolField(s.input, ["path"]), root) || toolSummary(s.input); return { kind, verb, target: full, full, mono: true }; }
  if (kind === "agent") { const full = toolField(s.input, ["description", "prompt"]); return { kind, verb, target: full.split("\n")[0]!, full, mono: false }; }
  const full = toolSummary(s.input);
  return { kind, verb, target: full.replace(/^https?:\/\//, ""), full, mono: false };
}

const n = (k: number, one: string, many = one + "s") => `${k} ${k === 1 ? one : many}`;
/** "Read 5 files, searched twice, edited 2 files, ran 4 commands": the same order every time, so it can be scanned. */
export function summarize(steps: Step[], root = ""): string {
  const by = new Map<Kind, Step[]>();
  for (const s of steps) { const k = kindOf(s.name), l = by.get(k); if (l) l.push(s); else by.set(k, [s]); }
  const files = (l: Step[]) => new Set(l.flatMap((s) => { const f = filesOf(s, root); return f.length ? f : [s.id]; })).size;
  const out: string[] = [];
  const add = (k: Kind, f: (l: Step[]) => string) => { const l = by.get(k); if (l) out.push(f(l)); };
  add("read", (l) => `read ${n(files(l), "file")}`);
  add("search", (l) => (l.length === 1 ? "searched once" : l.length === 2 ? "searched twice" : `searched ${l.length} times`));
  add("web", (l) => `looked up ${n(l.length, "page")}`);
  add("edit", (l) => `edited ${n(files(l), "file")}`);
  add("run", (l) => `ran ${n(l.length, "command")}`);
  add("agent", (l) => `delegated ${n(l.length, "task")}`);
  add("plan", () => "updated the plan");
  add("tool", (l) => `used ${n(l.length, "tool")}`);
  const s = out.join(", ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Every file a reply changed, once each, in the order they were first touched. */
export const changedFiles = (blocks: Block[], root = "") =>
  [...new Set(blocks.flatMap((b) => (b.k === "tool" && b.status === "ok" && kindOf(b.name) === "edit" ? filesOf(b, root) : [])))];

/** A reply as it is drawn: text, runs of consecutive steps, and everything else (questions, notices, errors…) on its own. */
export type Part = { t: "text"; key: string; text: string } | { t: "steps"; key: string; steps: Step[] } | { t: "block"; key: string; b: Exclude<Block, { k: "text" | "tool" }> };
export function partsOf(blocks: Block[]): Part[] {
  const out: Part[] = [];
  blocks.forEach((b, i) => {
    const last = out[out.length - 1];
    if (b.k === "text") { if (b.text.trim()) out.push({ t: "text", key: "x" + i, text: b.text }); }
    else if (b.k === "tool") { if (last?.t === "steps") last.steps.push(b); else out.push({ t: "steps", key: "s" + i, steps: [b] }); }
    else out.push({ t: "block", key: "b" + i, b });
  });
  return out;
}

const FOLD_FROM = 3;
/**
 * A finished reply's working-out (steps, and what the agent said between them) folds into one line; its answer does not. Questions, notices and
 * errors are never folded. Short replies, and ones that stopped without an answer, stay as they are.
 */
export function foldWork(parts: Part[]): { work: Part[]; steps: Step[]; shown: Part[] } {
  let last = -1;
  parts.forEach((p, i) => { if (p.t === "steps") last = i; });
  const steps = parts.flatMap((p) => (p.t === "steps" ? p.steps : []));
  if (steps.length < FOLD_FROM || !parts.slice(last + 1).some((p) => p.t === "text")) return { work: [], steps, shown: parts };
  return { work: parts.filter((p, i) => i <= last && p.t !== "block"), steps, shown: parts.filter((p, i) => i > last || p.t === "block") };
}

export const duration = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

/** Before and after of an edit, when the call carried them (and they arrived whole). */
export function editDiff(input: string): { before: string; after: string } | null {
  try {
    const o = JSON.parse(input) as Record<string, unknown>;
    const before = o.old_string ?? o.oldString, after = o.new_string ?? o.newString ?? o.content;
    return typeof after === "string" ? { before: typeof before === "string" ? before : "", after } : null;
  } catch { return null; }
}
