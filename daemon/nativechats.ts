import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { LIMITS, blockBytes, type Block, type Turn } from "../shared/agentchat.ts";

/**
 * Conversations that were not started in Doroko: the agent CLIs keep their own sessions on disk, and this reads them so they can be
 * brought into Doroko as ordinary conversations (agentchat.importNative) and continued with the agent's own resume.
 *
 * Only Claude Code so far (~/.claude/projects/<folder>/<session>.jsonl, one JSON object per line). Reading is strictly bounded:
 * only the session folder of the workspace, only files named like a session id, size limits, and everything rebuilt field by field.
 * The files can hold anything the person ever pasted or any tool printed, so nothing is read until the person picks it.
 */
export const NATIVE_AGENTS = ["claude-code"] as const;
export type NativeSession = { id: string; title: string; updatedAt: number; size: number };
export type NativeChat = { title: string; model?: string; startedAt: number; turns: Turn[] };

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_FILE = 64 * 1024 * 1024, HEAD = 256 * 1024, MAX_LISTED = 100, MAX_TURNS = 500;
const CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export const isSessionId = (s: unknown): s is string => typeof s === "string" && SESSION.test(s);
const root = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
/** Claude Code names a project's folder after its path, every character that is not a letter or digit turned into "-". */
const folderName = (path: string) => path.replace(/[^A-Za-z0-9]/g, "-");
const projectDir = (wsPath: string) => join(root(), folderName(wsPath));
const sameDir = (a: string, b: string) => { const n = (s: string) => resolve(s).replace(/[\\/]+$/, ""); return process.platform === "win32" || process.platform === "darwin" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b); };

function readHead(file: string, bytes: number): string {
  const fd = openSync(file, "r");
  try { const buf = Buffer.alloc(bytes); const n = readSync(fd, buf, 0, bytes, 0); return buf.subarray(0, n).toString("utf8"); } finally { closeSync(fd); }
}
const lines = (text: string) => text.split("\n").filter(Boolean);
function parse(line: string): any | null { try { const o = JSON.parse(line); return o && typeof o === "object" ? o : null; } catch { return null; } }

/** The words the person typed in a user message (null for tool results, commands and the harness's own notes). */
function promptOf(o: any): string | null {
  if (o.type !== "user" || o.isMeta || o.isSidechain || !o.message) return null;
  const c = o.message.content;
  let text = "";
  if (typeof c === "string") text = c;
  else if (Array.isArray(c)) {
    if (c.some((b: any) => b?.type === "tool_result")) return null;
    text = c.map((b: any) => (b?.type === "text" && typeof b.text === "string" ? b.text : b?.type === "image" ? "[image]" : "")).filter(Boolean).join("\n");
  } else return null;
  text = text.replace(CTRL, "").trim();
  if (!text || /^<(command-name|command-message|local-command|system-reminder|bash-)/.test(text)) return null;
  return text;
}
const title = (prompt: string) => (prompt.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 60) || "Claude Code session";

/** The sessions Claude Code kept for this folder, newest first. Their titles are the first thing the person typed. */
export function listClaude(wsPath: string): NativeSession[] {
  const dir = projectDir(wsPath), out: NativeSession[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const files = names.filter((n) => n.endsWith(".jsonl") && isSessionId(n.slice(0, -6))).flatMap((n) => { try { const s = statSync(join(dir, n)); return s.isFile() && s.size > 0 ? [{ id: n.slice(0, -6), size: s.size, at: s.mtimeMs }] : []; } catch { return []; } })
    .sort((a, b) => b.at - a.at).slice(0, MAX_LISTED);
  for (const f of files) {
    try {
      let first: string | null = null, cwd = "";
      for (const l of lines(readHead(join(dir, f.id + ".jsonl"), HEAD))) {
        const o = parse(l); if (!o) continue;
        if (!cwd && typeof o.cwd === "string") cwd = o.cwd;
        if (first === null) first = promptOf(o);
        if (first !== null && cwd) break;
      }
      if (cwd && !sameDir(cwd, wsPath)) continue; // a different folder that encodes to the same name
      if (first === null) continue; // nothing was ever typed in it
      out.push({ id: f.id, title: title(first), updatedAt: Math.round(f.at), size: f.size });
    } catch { /* an unreadable file is not listed */ }
  }
  return out;
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(CTRL, "").slice(0, max) : "");
function toolOutput(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (b?.type === "text" && typeof b.text === "string" ? b.text : b?.type === "image" ? "[image]" : "")).filter(Boolean).join("\n");
  return "";
}

/** One whole session as Doroko turns: each thing the person typed, then what the agent did and said until the next one. */
export function readClaude(wsPath: string, session: string): NativeChat {
  if (!isSessionId(session)) throw new Error("not a session id");
  const dir = projectDir(wsPath), file = resolve(dir, session + ".jsonl");
  if (!file.startsWith(resolve(dir) + sep)) throw new Error("not a session of this workspace");
  let size: number;
  try { size = statSync(file).size; } catch { throw new Error("that session is no longer there"); }
  if (size > MAX_FILE) throw new Error("that session is too large to bring in");
  const turns: Turn[] = [], tools = new Map<string, Extract<Block, { k: "tool" }>>();
  let cur: Turn | null = null, model = "", n = 0, cwd = "";
  const end = (at: number) => { if (cur) { cur.endedAt = at || cur.startedAt; } };
  for (const l of lines(readFileSync(file, "utf8"))) {
    const o = parse(l);
    if (!o || o.isSidechain) continue;
    const at = Date.parse(o.timestamp) || 0;
    if (!cwd && typeof o.cwd === "string") cwd = o.cwd;
    const prompt = promptOf(o);
    if (prompt !== null) {
      end(at);
      cur = { id: Math.random().toString(16).slice(2, 14).padEnd(12, "0"), prompt: prompt.slice(0, 20_000), attachments: [], startedAt: at, endedAt: at, state: "done", blocks: [], rev: ++n };
      turns.push(cur);
      continue;
    }
    if (!cur) continue;
    const c = o.message?.content;
    if (o.type === "assistant" && Array.isArray(c)) {
      if (typeof o.message.model === "string" && !o.message.model.startsWith("<")) model = o.message.model.slice(0, 100);
      for (const b of c) {
        if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) cur.blocks.push({ k: "text", text: text(b.text, 200_000) });
        else if (b?.type === "tool_use" && typeof b.id === "string") {
          let input = ""; try { input = JSON.stringify(b.input ?? {}); } catch { /* left empty */ }
          const t: Extract<Block, { k: "tool" }> = { k: "tool", id: text(b.id, 80), name: text(b.name, 80), input: input.slice(0, LIMITS.toolInput), status: "ok", output: "" };
          cur.blocks.push(t); tools.set(b.id, t);
        }
      }
      cur.endedAt = at || cur.endedAt; cur.rev = ++n;
    } else if (o.type === "user" && Array.isArray(c)) {
      for (const b of c) {
        if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        const t = tools.get(b.tool_use_id);
        if (t) { t.output = text(toolOutput(b.content), LIMITS.toolOutput); if (b.is_error === true) t.status = "error"; }
      }
      cur.endedAt = at || cur.endedAt;
    }
  }
  end(0);
  for (const t of turns) { // the same per-reply size bound as any reply: the newest blocks stay
    let bytes = t.blocks.reduce((a, b) => a + blockBytes(b), 0);
    while (bytes > LIMITS.turnBytes && t.blocks.length > 1) bytes -= blockBytes(t.blocks.shift()!);
  }
  const kept = turns.filter((t) => t.blocks.length || t.prompt).slice(-MAX_TURNS).map((t, i) => ({ ...t, rev: i + 1 }));
  if (!kept.length) throw new Error("that session has no conversation in it");
  return { title: title(kept[0]!.prompt), ...(model ? { model } : {}), startedAt: kept[0]!.startedAt, turns: kept };
}
