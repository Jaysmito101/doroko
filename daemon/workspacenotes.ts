import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
    for (const [key, value] of Object.entries(value)) if (Array.isArray(value))
      out[key] = value.filter((n): n is WorkspaceNote => !!n && typeof n === "object" && ID.test(n.id) && typeof n.title === "string" && typeof n.content === "string" && typeof n.createdAt === "number" && typeof n.updatedAt === "number").slice(0, MAX_NOTES);
    return out;
  } catch { return {}; }
}

function write(store: Store) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const target = file(), temp = target + ".tmp";
  writeFileSync(temp, JSON.stringify(store), { mode: 0o600 });
  try { chmodSync(temp, 0o600); } catch {}
  renameSync(temp, target);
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

/** A small, clearly delimited project context shared by every agent run in the workspace. */
export function promptContext(wsId: string): string {
  const notes = list(wsId);
  if (!notes.length) return "";
  let body = "Workspace notes supplied by the user. Apply them when relevant:\n";
  for (const note of notes) {
    const part = `\n### ${note.title}\n${note.content}\n`;
    if (body.length + part.length > 18_000) break;
    body += part;
  }
  return `\n\n[${body.trim()}]\n`;
}
