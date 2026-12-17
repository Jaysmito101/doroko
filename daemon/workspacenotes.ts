import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { writeAtomic } from "./atomicfile.ts";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { WorkspaceNote } from "../shared/continuous.ts";
import { configDir } from "./paths.ts";
import { notify } from "./watch.ts";
import * as ws from "./workspaces.ts";

const file = () => join(configDir(), "workspace-notes.json");
const ID = /^[0-9a-f]{16}$/;
const MAX_NOTES = 40, MAX_CONTENT = 4000;
type Store = Record<string, WorkspaceNote[]>;

function read(): Store {
  try {
    const value = JSON.parse(readFileSync(file(), "utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: Store = {};
    for (const [key, list] of Object.entries(value)) if (Array.isArray(list))
      out[key] = list.filter((n): n is WorkspaceNote => !!n && typeof n === "object" && ID.test(n.id) && typeof n.title === "string" && typeof n.content === "string" && typeof n.createdAt === "number" && typeof n.updatedAt === "number").slice(0, MAX_NOTES);
    return out;
  } catch { return {}; }
}

function write(store: Store) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeAtomic(file(), JSON.stringify(store));
  syncFiles(store);
}

export function list(wsId: string): WorkspaceNote[] {
  ws.get(wsId);
  return read()[wsId] ?? [];
}

export function save(wsId: string, id: string | undefined, title: string, content: string): WorkspaceNote {
  ws.get(wsId);
  const store = read();
  const notes = store[wsId] ?? [];
  const existing = id ? notes.find((n) => n.id === id) : undefined;
  if (id && !existing) throw new Error("unknown workspace note");
  if (!existing && notes.length >= MAX_NOTES) throw new Error(`a workspace can have at most ${MAX_NOTES} notes`);
  const now = Date.now();
  const note: WorkspaceNote = { id: existing?.id ?? randomBytes(8).toString("hex"), title: title.trim(), content: content.trim(), createdAt: existing?.createdAt ?? now, updatedAt: now };
  store[wsId] = existing ? notes.map((n) => n.id === note.id ? note : n) : [...notes, note];
  write(store);
  notify(wsId, "notes");
  return note;
}

export function remove(wsId: string, id: string) {
  ws.get(wsId);
  const store = read();
  store[wsId] = (store[wsId] ?? []).filter((n) => n.id !== id);
  write(store);
  notify(wsId, "notes");
  return {};
}

/** Where every note on this device is mirrored as a file (<workspace id>/<note id>.md, title on the first line), so agents can rg them. */
export const notesDir = () => join(configDir(), "notes");

function syncFiles(store: Store = read()) {
  const root = notesDir();
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const d of readdirSync(root)) if (!store[d]?.length) rmSync(join(root, d), { recursive: true, force: true });
    for (const [wsId, notes] of Object.entries(store)) {
      if (!ID_WS.test(wsId) || !notes.length) continue;
      const dir = join(root, wsId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const keep = new Set(notes.map((n) => `${n.id}.md`));
      for (const f of readdirSync(dir)) if (!keep.has(f)) rmSync(join(dir, f), { force: true });
      for (const n of notes) writeAtomic(join(dir, `${n.id}.md`), `# ${n.title}\n\n${n.content}\n`);
    }
  } catch { /* the files are a convenience; the bridge reads the store itself */ }
}
const ID_WS = /^[A-Za-z0-9_-]{1,64}$/;
let synced = false;
const INLINE_MAX = 1500;

/**
 * What an agent's prompt carries about the notes (once per agent session; see agentchat): small notes whole, otherwise their titles and where
 * to look, so the agent searches or reads only the parts it needs. Empty when the workspace has no notes.
 */
export function promptContext(wsId: string): string {
  let notes: WorkspaceNote[];
  try { notes = list(wsId); } catch { return ""; }
  if (!notes.length) return "";
  if (!synced) { syncFiles(); synced = true; }
  // Small notes cost about as much as a pointer to them, and rules the person always wants followed must not depend on the agent looking.
  const full = notes.map((n) => `### ${n.title}\n${n.content}`).join("\n\n");
  if (full.length <= INLINE_MAX) return `\n\n[Workspace notes from the user; apply them when relevant:\n${full}]`;
  let titles = "";
  let shown = 0;
  for (const n of notes) {
    const t = JSON.stringify(n.title.slice(0, 60));
    if (titles.length + t.length > 500) break;
    titles += (shown++ ? ", " : "") + t;
  }
  const more = notes.length > shown ? ` +${notes.length - shown} more` : "";
  return `\n\n[Workspace notes from the user (not inlined): ${titles}${more}. When relevant, fetch only what you need: bridge notes.search / notes.read, or rg -i <term> "${join(notesDir(), wsId)}".]`;
}

/** Changes when the notes do: a resumed conversation is told about them again only then. */
export const notesKey = (wsId: string) => { try { return list(wsId).map((n) => n.id + n.updatedAt).join(","); } catch { return ""; } };

// ---------------- reading parts of notes (the bridge, here or for another device) ----------------
export type NotesQuery = { op: "list" | "search" | "read"; ws?: string; query?: string; context?: number; limit?: number; id?: string; from?: number; lines?: number };
const OUT_MAX = 8000, LINE_MAX = 300;

/** The workspaces a query covers: one by id or name, or "all" (default: `current`, or all when there is none). */
function scope(which: string | undefined, current: string | undefined): { id: string; name: string; notes: WorkspaceNote[] }[] {
  const store = read(), all = ws.load();
  const want = which ?? current ?? "all";
  if (want === "all") return all.map((w) => ({ id: w.id, name: w.name, notes: store[w.id] ?? [] })).filter((x) => x.notes.length);
  const w = all.find((x) => x.id === want) ?? all.find((x) => x.name.toLowerCase() === want.toLowerCase());
  if (!w) throw new Error(`no workspace "${want}" on this device (use ws "all", or notes.list with ws "all" to see them)`);
  return [{ id: w.id, name: w.name, notes: store[w.id] ?? [] }];
}

const cap = (out: string) => out.length > OUT_MAX ? out.slice(0, OUT_MAX) + "\n[cut: narrow the search or read fewer lines]" : out;

/** Compact plain text, made to cost an agent as few tokens as possible. */
export function queryNotes(q: NotesQuery, current?: string): string {
  const spaces = scope(q.op === "read" ? q.ws ?? "all" : q.ws, current);
  // notes from another workspace say which; the agent's own are unprefixed
  const head = (s: { id: string; name: string }, n: WorkspaceNote) => `${s.id !== current ? s.name + " / " : ""}${n.id} ${JSON.stringify(n.title)}`;
  if (q.op === "list") {
    const rows = spaces.flatMap((s) => s.notes.map((n) => `${head(s, n)} (${n.content.split("\n").length} lines)`));
    return rows.length ? cap(rows.join("\n")) : "no notes";
  }
  if (q.op === "read") {
    for (const s of spaces) for (const n of s.notes) if (n.id === q.id) {
      const lines = n.content.split("\n");
      const from = Math.max(1, q.from ?? 1), count = Math.min(200, q.lines ?? 60), to = Math.min(lines.length, from + count - 1);
      const body = lines.slice(from - 1, to).map((l) => l.slice(0, LINE_MAX)).join("\n");
      return cap(`${head(s, n)} lines ${from}-${to} of ${lines.length}\n${body}`);
    }
    throw new Error("unknown note (notes.list shows the ids)");
  }
  // search: plain case-insensitive substrings (no regular expressions, so a query cannot hang the daemon); "a|b" matches either
  const terms = (q.query ?? "").toLowerCase().split("|").map((t) => t.trim()).filter(Boolean);
  if (!terms.length) throw new Error("query is empty");
  const ctx = Math.min(3, q.context ?? 0), limit = Math.min(50, q.limit ?? 20);
  const out: string[] = [];
  let hits = 0;
  for (const s of spaces) for (const n of s.notes) {
    const lines = [n.title, ...n.content.split("\n")];
    const keep = new Set<number>();
    for (let i = 0; i < lines.length && hits < limit; i++) if (terms.some((t) => lines[i]!.toLowerCase().includes(t))) {
      hits++;
      for (let j = Math.max(1, i - ctx); j <= Math.min(lines.length - 1, i + ctx); j++) keep.add(j);
      if (i === 0) keep.add(0);
    }
    if (!keep.size) continue;
    out.push(head(s, n));
    for (const i of [...keep].sort((a, b) => a - b)) if (i > 0) out.push(`${i}: ${lines[i]!.slice(0, LINE_MAX)}`);
  }
  if (!out.length) return "no matches";
  return cap(out.join("\n") + (hits >= limit ? `\n[stopped at ${limit} matches]` : ""));
}
