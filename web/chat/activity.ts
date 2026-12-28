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

export type Described = { kind: Kind; /** "Read" / "Reading" */ verb: string; /** What it acted on, shortened. */ target: string; /** The whole of it. */ full: string; mono: boolean; /** What the agent said the command is for. */ about?: string };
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
  if (kind === "run") { const full = bareCommand(toolField(s.input, ["command", "cmd", "script"]) || toolSummary(s.input)); const about = toolField(s.input, ["description"]).split("\n")[0]!; return { kind, verb, target: full.split("\n")[0]!, full, mono: true, ...(about ? { about } : {}) }; }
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

// Codex can report this startup warning twice as an error in the same reply.
const hookTrustWarning = /^`?--dangerously-bypass-hook-trust`? is enabled\. Enabled hooks may run without review for this invocation\.$/;

/** A reply as it is drawn: text, runs of consecutive steps, and everything else (questions, notices, errors…) on its own. */
export type Part = { t: "text"; key: string; text: string } | { t: "steps"; key: string; steps: Step[] } | { t: "block"; key: string; b: Exclude<Block, { k: "text" | "tool" }> };
export function partsOf(blocks: Block[]): Part[] {
  const out: Part[] = [];
  let warnedAboutHooks = false;
  blocks.forEach((b, i) => {
    const last = out[out.length - 1];
    if (b.k === "text") { if (b.text.trim()) out.push({ t: "text", key: "x" + i, text: b.text }); }
    else if (b.k === "tool") { if (last?.t === "steps") last.steps.push(b); else out.push({ t: "steps", key: "s" + i, steps: [b] }); }
    else if (b.k === "error" && hookTrustWarning.test(b.text.trim())) {
      if (warnedAboutHooks) return;
      warnedAboutHooks = true;
      out.push({ t: "block", key: "b" + i, b: { k: "notice", level: "warn", title: "Enabled hooks may run without review for this reply.", body: "" } });
    } else out.push({ t: "block", key: "b" + i, b });
  });
  return out;
}

const FOLD_FROM = 3;
/**
 * A finished reply's working-out (steps, and what the agent said between them) folds into one line; its answer does not. Questions, notices and
 * errors are never folded. Short replies, and ones that stopped without an answer, stay as they are.
 */
export function foldWork(parts: Part[], minimum = FOLD_FROM): { work: Part[]; steps: Step[]; shown: Part[] } {
  let last = -1;
  parts.forEach((p, i) => { if (p.t === "steps") last = i; });
  const steps = parts.flatMap((p) => (p.t === "steps" ? p.steps : []));
  if (steps.length < minimum || !parts.slice(last + 1).some((p) => p.t === "text")) return { work: [], steps, shown: parts };
  return { work: parts.filter((p, i) => i <= last && p.t !== "block"), steps, shown: parts.filter((p, i) => i > last || p.t === "block") };
}

export const duration = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

/** Before and after of an edit, when the call carried them (and they arrived whole): one replacement, several (MultiEdit), a new file, a notebook cell. */
export function editDiff(input: string): { before: string; after: string }[] | null {
  try {
    const o = JSON.parse(input) as Record<string, unknown>;
    const one = (x: Record<string, unknown>) => {
      const before = x.old_string ?? x.oldString, after = x.new_string ?? x.newString ?? x.content ?? x.new_source;
      return typeof after === "string" ? { before: typeof before === "string" ? before : "", after } : null;
    };
    if (Array.isArray(o.edits)) { const all = o.edits.map((e) => (e && typeof e === "object" ? one(e as Record<string, unknown>) : null)); return all.length && all.every(Boolean) ? all as { before: string; after: string }[] : null; }
    const d = one(o);
    return d ? [d] : null;
  } catch { return null; }
}

/** Lines added and removed by a reply's edits, as far as the calls carried them (an estimate: a whole-file write counts every line as added). */
export function lineCounts(blocks: Block[]): { add: number; del: number } {
  let add = 0, del = 0;
  for (const b of blocks) if (b.k === "tool" && b.status === "ok" && kindOf(b.name) === "edit") for (const d of editDiff(b.input) ?? []) {
    const before = d.before ? d.before.replace(/\n$/, "").split("\n").length : 0, after = d.after ? d.after.replace(/\n$/, "").split("\n").length : 0;
    add += after; del += before;
  }
  return { add, del };
}

// ---------------- the agent's plan (Claude Code TodoWrite, opencode todowrite, Codex todo_list / update_plan) ----------------
export type PlanItem = { text: string; state: "done" | "doing" | "todo" };
export function planOf(input: string): PlanItem[] | null {
  try {
    const o = JSON.parse(input) as Record<string, unknown>;
    const list = o.todos ?? o.items ?? o.plan;
    if (!Array.isArray(list)) return null;
    const items = list.map((x): PlanItem | null => {
      if (!x || typeof x !== "object") return null;
      const r = x as Record<string, unknown>;
      const text = [r.content, r.text, r.step, r.title].find((v): v is string => typeof v === "string" && !!v.trim());
      if (!text) return null;
      const st = typeof r.status === "string" ? r.status.toLowerCase() : r.completed === true ? "completed" : "pending";
      const doing = /progress|active|doing|running/.test(st);
      return { text: doing && typeof r.activeForm === "string" && r.activeForm ? r.activeForm : text, state: /complete|done/.test(st) ? "done" : doing ? "doing" : "todo" };
    }).filter((x): x is PlanItem => !!x);
    return items.length ? items : null;
  } catch { return null; }
}
/** The newest plan in a reply, if the agent kept one. */
export function latestPlan(blocks: Block[]): PlanItem[] | null {
  for (let i = blocks.length - 1; i >= 0; i--) { const b = blocks[i]!; if (b.k === "tool" && kindOf(b.name) === "plan") { const p = planOf(b.input); if (p) return p; } }
  return null;
}

/** Search output as places: "path:line:text" (grep -n, rg) or bare paths (glob, find), relative to the workspace. Empty when it is neither. */
export function searchHits(output: string, root = ""): { path: string; line?: number; text?: string }[] {
  const out: { path: string; line?: number; text?: string }[] = [];
  for (const raw of output.split("\n").slice(0, 400)) {
    const l = raw.trimEnd();
    if (!l) continue;
    const m = /^((?:[A-Za-z]:)?[^:\n]+?):(\d+):(.*)$/.exec(l);
    if (m) { out.push({ path: relative(m[1]!, root), line: Number(m[2]), text: m[3]!.trim() }); continue; }
    if (/^[^\s:]+\.[A-Za-z0-9]{1,8}$|^[^\s:]+\/[^\s:]+$/.test(l)) { out.push({ path: relative(l, root) }); continue; }
    return []; // anything else: not a list of places, show it as it came
  }
  return out;
}

/** Local web servers a reply's commands reported ("Local: http://localhost:5173/"), newest last, once each: worth a preview. */
export function previewUrls(blocks: Block[]): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.k !== "tool" || kindOf(b.name) !== "run") continue;
    for (const m of b.output.matchAll(/\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})(?:\/[^\s"'<>)\]]*)?/g)) {
      const u = m[0].replace("0.0.0.0", "localhost").replace(/[.,;:]+$/, "");
      if (!out.includes(u)) out.push(u);
    }
  }
  return out.slice(-3);
}

// ---------------- what came out of a step ----------------
/** A file as the Read tools print it ("  12→text"): its lines and the number of the first. Null when it is anything else. */
export function numbered(output: string): { from: number; text: string } | null {
  const ls = output.split("\n"), out: string[] = [];
  let from = 0;
  for (const l of ls) {
    const m = /^\s*(\d+)(?:→|\t)(.*)$/.exec(l);
    if (!m) { if (out.length && (!l.trim() || /^<system-reminder>|^…|…$/.test(l))) break; return null; }
    if (!out.length) from = Number(m[1]); else if (Number(m[1]) !== from + out.length) return null;
    out.push(m[2]!);
  }
  return out.length ? { from, text: out.join("\n") } : null;
}

/** The exit code Claude Code puts on the first line of a failed command, and the rest. */
export const exitOf = (output: string): { code?: number; rest: string } => { const m = /^Exit code (\d+)(?:\n|$)/.exec(output); return m ? { code: Number(m[1]), rest: output.slice(m[0].length) } : { rest: output }; };

const TESTS = /\b(test|tests|jest|vitest|pytest|ctest|mocha|playwright)\b/;
/** What a finished step amounted to, in a few characters: "27 passed", "+12 −3", "40 lines". */
export function outcome(s: Step): { text: string; bad?: boolean } | null {
  if (s.status === "running") return null;
  const kind = kindOf(s.name), count = (k: number, one: string, many = one + "s") => `${k} ${k === 1 ? one : many}`;
  if (kind === "run") {
    if (TESTS.test(toolField(s.input, ["command", "cmd", "script"]) || s.input)) {
      const sum = (re: RegExp) => [...s.output.matchAll(re)].reduce((a, m) => a + Number(m[1]), 0);
      const pass = sum(/(?:^|[\s,])(\d+) pass(?:ed|ing)?\b/gm), fail = sum(/(?:^|[\s,])(\d+) fail(?:ed|ures?|ing)?\b/gm);
      if (pass || fail) return { text: [pass && `${pass} passed`, fail && `${fail} failed`].filter(Boolean).join(", "), ...(fail ? { bad: true } : {}) };
    }
    const { code } = exitOf(s.output);
    return code ? { text: `exit ${code}`, bad: true } : null;
  }
  if (s.status === "error") return null;
  if (kind === "edit") {
    const { add, del } = lineCounts([s]);
    return add || del ? { text: [add && `+${add}`, del && `−${del}`].filter(Boolean).join(" ") } : null;
  }
  if (kind === "read") { const f = numbered(s.output); return f ? { text: count(f.text.split("\n").length, "line") } : null; }
  if (kind === "search") { const h = searchHits(s.output); return h.length ? { text: count(h.length, "result") } : null; }
  return null;
}

/** A call's arguments by name, for reading: text as it is, anything else as JSON. Null when they did not arrive whole. */
export function argsOf(input: string): [string, string][] | null {
  try {
    const o = JSON.parse(input) as unknown;
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    return Object.entries(o).filter(([, v]) => v !== null && v !== "" && v !== undefined).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v, null, 2)]);
  } catch { return null; }
}

/** A long output's start and end (a command's result is usually at the end), and how many lines are between them. */
export function ends(all: string[], first: number, last: number): { head: string[]; skipped: number; tail: string[] } {
  return all.length <= first + last + 5 ? { head: all, skipped: 0, tail: [] } : { head: all.slice(0, first), skipped: all.length - first - last, tail: all.slice(-last) };
}
/** "0.4s", "12s", "2m 5s"; nothing for what took no noticeable time. */
export const took = (s: Step): string => { const ms = s.at && s.endedAt ? s.endedAt - s.at : 0; return ms < 300 ? "" : ms < 10_000 ? (ms / 1000).toFixed(1) + "s" : duration(ms); };
