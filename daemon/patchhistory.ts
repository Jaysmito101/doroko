import { chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { renameRetrying } from "./atomicfile.ts";
import { join, resolve } from "node:path";
import type { ContinuousProposal, ReviewAttachment } from "../shared/continuous.ts";
import type { AgentEvent } from "./agentparse.ts";
import { isInside } from "./policy.ts";

/**
 * Everything agents did on one continuous patch, so later sessions on it (rework, retries, resumes) continue from it instead of redoing it.
 * Kept in the run's private folder, next to its review attachments:
 *   sessions/NNN.jsonl   the complete CLI output of a session (every message, tool call and full tool result)
 *   sessions/NNN.md      a readable log of the same session (long outputs shortened)
 *   sessions/NNN.err.log what the CLI printed on stderr, when anything
 *   index.json           when each session ran, why, and how it ended
 *   partial.patch        changes left by the last session when it ended without delivering a patch (failure, retry, pause)
 * Before a later session starts, all of it is copied into the worktree as .doroko-history-<patch id>/ (see writeWorktreeHistory),
 * removed again before the patch is captured, and never part of the patch.
 */

const HEX = /^[0-9a-f]{16}$/;
/** A provider session id we pass back to its CLI: never empty, never option-like. */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

export type SessionInfo = { n: number; kind: string; startedAt: number; endedAt?: number; outcome?: string; sessionId?: string; worked?: boolean };

/** The provider session the next session on this patch should continue: the newest one the CLI reported an id for. */
export function lastSessionId(dir: string): string | undefined {
  return readIndex(dir).sort((a, b) => b.n - a.n).map((item) => item.sessionId).find((id): id is string => typeof id === "string" && SESSION_ID.test(id));
}

export const historyDir = (taskDir: string, proposalId: string) => {
  if (!HEX.test(proposalId)) throw new Error("invalid patch id");
  return join(taskDir, `history-${proposalId}`);
};
export const worktreeHistoryName = (proposalId: string) => `.doroko-history-${proposalId}`;

function secure(path: string) { mkdirSync(path, { recursive: true, mode: 0o700 }); }

export function readIndex(dir: string): SessionInfo[] {
  try {
    const list = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
    return Array.isArray(list) ? list.filter((item) => item && Number.isInteger(item.n) && item.n > 0) : [];
  } catch { return []; }
}
function writeIndex(dir: string, list: SessionInfo[]) { secure(dir); writeFileSync(join(dir, "index.json"), JSON.stringify(list, null, 1), { mode: 0o600 }); }

const pad = (n: number) => String(n).padStart(3, "0");
/** A markdown fence longer than any backtick run in the text, so outputs cannot break out of their block. */
const fenced = (text: string) => { const run = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)); const f = "`".repeat(run + 1); return `${f}\n${text.replace(/\n$/, "")}\n${f}\n`; };

/** Writes one agent session to disk while it runs. */
export class SessionRecorder {
  readonly n: number;
  private files = new Map<string, { fd: number; failed: boolean }>();
  /** true once the agent used a tool in this session, i.e. it did real work */
  worked = false;
  private text = "";
  constructor(private dir: string, kind: string) {
    secure(join(dir, "sessions"));
    const index = readIndex(dir);
    this.n = Math.max(0, ...index.map((item) => item.n)) + 1;
    index.push({ n: this.n, kind, startedAt: Date.now() });
    writeIndex(dir, index);
    this.write("md", `# Session ${this.n}: ${kind}\n\nStarted ${new Date().toISOString()}.\n\n`);
  }
  private write(which: "jsonl" | "md" | "err", text: string) {
    if (!text) return;
    let file = this.files.get(which);
    if (!file) {
      const name = which === "err" ? `${pad(this.n)}.err.log` : `${pad(this.n)}.${which}`;
      file = { fd: openSync(join(this.dir, "sessions", name), "a", 0o600), failed: false };
      this.files.set(which, file);
    }
    if (file.failed) return;
    // Everything is kept, however long the session runs. Only a failing disk (full, removed) ends recording, never the agent.
    try { writeSync(file.fd, Buffer.from(text, "utf8")); } catch { file.failed = true; }
  }
  stdout(text: string) { this.write("jsonl", text); }
  stderr(text: string) { this.write("err", text); }
  private flushText() { if (this.text.trim()) this.write("md", `${this.text.trim()}\n\n`); this.text = ""; }
  event(event: AgentEvent) {
    if (event.t === "text") { this.text += event.delta; return; }
    if (event.t === "textstart") { this.flushText(); return; }
    this.flushText();
    if (event.t === "tool") this.worked = true;
    if (event.t === "tool") this.write("md", `### Tool: ${event.name}\n\n${fenced(event.input)}\n`);
    else if (event.t === "toolres") this.write("md", `Result (${event.ok ? "ok" : "error"}):\n\n${fenced(event.output || "(no output)")}\n`);
    else if (event.t === "error") this.write("md", `**Error:** ${event.text}\n\n`);
    else if (event.t === "step") this.write("md", `_${event.name}${event.detail ? `: ${event.detail}` : ""} (${event.state})_\n\n`);
    else if (event.t === "session") {
      const index = readIndex(this.dir), item = index.find((entry) => entry.n === this.n);
      if (item && !item.sessionId) { item.sessionId = event.id; writeIndex(this.dir, index); }
    }
  }
  close(outcome: string) {
    this.flushText();
    this.write("md", `---\n\nEnded ${new Date().toISOString()}: ${outcome}\n`);
    for (const file of this.files.values()) { try { closeSync(file.fd); } catch {} }
    this.files.clear();
    const index = readIndex(this.dir), item = index.find((entry) => entry.n === this.n);
    if (item) { item.endedAt = Date.now(); item.outcome = outcome; item.worked = this.worked; writeIndex(this.dir, index); }
  }
}

export const partialPath = (dir: string) => join(dir, "partial.patch");
/** Where git writes a session's unfinished changes before savePartial takes them (any size: git writes the file itself). */
export const partialDraftPath = (dir: string) => { secure(dir); return join(dir, "partial.draft.patch"); };
/** Keeps the changes a session left behind without delivering them (from partialDraftPath); an empty diff clears what was kept. */
export function savePartial(dir: string, session: number) {
  const draft = join(dir, "partial.draft.patch");
  let size = 0;
  try { size = lstatSync(draft).size; } catch {}
  if (size === 0) { rmSync(draft, { force: true }); clearPartial(dir); return false; }
  renameRetrying(draft, partialPath(dir));
  try { chmodSync(partialPath(dir), 0o600); } catch {}
  writeFileSync(join(dir, "partial.json"), JSON.stringify({ session }), { mode: 0o600 });
  return true;
}
export function partialSession(dir: string): number | undefined {
  try { const n = JSON.parse(readFileSync(join(dir, "partial.json"), "utf8")).session; return Number.isInteger(n) ? n : undefined; } catch { return undefined; }
}
export function clearPartial(dir: string) { rmSync(partialPath(dir), { force: true }); rmSync(join(dir, "partial.json"), { force: true }); }
export function removeHistory(dir: string) { rmSync(dir, { recursive: true, force: true }); }

/** True when there is anything earlier for a session to build on. */
export function hasHistory(dir: string, proposal: ContinuousProposal) { return proposal.revisions.length > 0 || readIndex(dir).length > 0; }

/**
 * Copies the patch's history into `target` (inside the new worktree) with a README that says what is there.
 * `attachmentSource` resolves a stored review attachment to its private file, or undefined when it is gone.
 */
export function writeWorktreeHistory(target: string, dir: string, proposal: ContinuousProposal, info: { prompt?: string; partialRestored?: number }, attachmentSource: (attachment: ReviewAttachment) => string | undefined) {
  if (existsSync(target)) throw new Error("patch history path already exists in the base worktree");
  mkdirSync(target, { recursive: true });
  const lines: string[] = [
    `# Earlier work on this patch`,
    ``,
    `Everything Doroko kept from earlier agent sessions on this patch${info.prompt ? ` (work prompt: ${info.prompt})` : ""}, starting from base commit ${proposal.baseCommit}.`,
    `Build on it: reuse what those sessions found, decided and verified. Do not repeat investigation, commands or changes that are already done; do only what is still needed.`,
    `This folder is context only. Doroko deletes it after this session and it never becomes part of the patch: do not edit it and do not refer to it from code.`,
    ``,
  ];
  if (info.partialRestored) lines.push(`## Unfinished changes`, ``, `The worktree already contains the changes session ${info.partialRestored} made before it ended without delivering a patch (see sessions/${pad(info.partialRestored)}.md for why). Continue from them; do not start over.`, ``);
  if (proposal.revisions.length) {
    lines.push(`## Delivered revisions (oldest first)`, ``);
    for (const revision of proposal.revisions) {
      const folder = join(target, `revision-${revision.revision}`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "patch.diff"), revision.diff);
      writeFileSync(join(folder, "explanation.md"), revision.explanation + "\n");
      const comments = revision.reviewComments ?? [];
      const feedback = revision.feedback ?? (comments.length ? `Inline review comments:\n${comments.map((item) => `- ${item.file}:${item.line} (${item.side}): ${item.text}`).join("\n")}` : "");
      if (feedback) writeFileSync(join(folder, "feedback.md"), `# Review feedback on revision ${revision.revision}\n\n${feedback}\n`);
      const copied: string[] = [];
      for (const attachment of revision.attachments.filter((item) => item.source !== "reviewer")) {
        const source = attachmentSource(attachment);
        if (!source) continue;
        mkdirSync(join(folder, "attachments"), { recursive: true });
        const name = attachment.name.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "_") || `attachment-${attachment.id}`;
        copyFileSync(source, join(folder, "attachments", `${attachment.id.slice(0, 6)}-${name}`));
        copied.push(name);
      }
      lines.push(`- revision-${revision.revision}/ (${new Date(revision.createdAt).toISOString()}): ${revision.summary.slice(0, 200)} patch.diff, explanation.md${feedback ? ", feedback.md (the review it got)" : ""}${copied.length ? `, attachments/ (${copied.join(", ")})` : ""}`);
    }
    lines.push(``);
  }
  const sessions = readIndex(dir).sort((a, b) => a.n - b.n);
  if (sessions.length) {
    lines.push(`## Agent sessions (oldest first)`, ``, `NNN.md is a readable log (long outputs shortened). NNN.jsonl is the complete CLI output of that session: every message, tool call and full tool result; search it when the readable log is not enough.`, ``);
    mkdirSync(join(target, "sessions"), { recursive: true });
    for (const session of sessions) {
      const files: string[] = [];
      for (const name of [`${pad(session.n)}.md`, `${pad(session.n)}.jsonl`, `${pad(session.n)}.err.log`]) {
        const source = join(dir, "sessions", name);
        try { if (!lstatSync(source).isFile()) continue; } catch { continue; }
        // A copy, never a link: the agent may write in its worktree, and the kept history must not change. Cloned where the disk supports it, so large transcripts are cheap.
        copyFileSync(source, join(target, "sessions", name), constants.COPYFILE_FICLONE); files.push(`sessions/${name}`);
      }
      lines.push(`- Session ${session.n}, ${session.kind}, ${new Date(session.startedAt).toISOString()}: ${session.outcome ?? "ended without a recorded outcome (the daemon restarted)"}. ${files.join(", ") || "no files kept"}`);
    }
    lines.push(``);
  }
  writeFileSync(join(target, "README.md"), lines.join("\n"));
}

/** Resolves a stored review attachment inside the run's private folder, refusing anything that is not a plain file there. */
export function storedAttachment(taskDir: string, proposalId: string, attachment: ReviewAttachment, extension: string): string | undefined {
  if (!extension || !HEX.test(attachment.id) || attachment.storageName !== `${proposalId}-${attachment.id}${extension}`) return undefined;
  const root = resolve(taskDir), source = resolve(root, attachment.storageName);
  try {
    const info = lstatSync(source);
    return isInside(root, source) && info.isFile() && !info.isSymbolicLink() ? source : undefined;
  } catch { return undefined; }
}
