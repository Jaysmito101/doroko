import type { ReviewAttachment } from "../shared/continuous.ts";
import { titleFromExplanation } from "../shared/patchtitle.ts";

export type SplitRow = { before?: string; after?: string; oldLine?: number; newLine?: number; hunk?: string; kind: "context" | "change" | "add" | "remove" | "hunk" };
export type SplitFile = { path: string; rows: SplitRow[]; added: number; removed: number };
/** One line of a unified view: what it is, its text, the number shown in the gutter and which side a comment on it belongs to. */
export type UniRow = { kind: "hunk" | "ctx" | "add" | "del"; text: string; line?: number; side?: "before" | "after" };

export function splitDiff(diff: string, knownFiles: string[]): SplitFile[] {
  const files: SplitFile[] = [];
  let file: SplitFile | null = null, oldLine = 0, newLine = 0, inHunk = false;
  let removed: { text: string; line: number }[] = [], added: { text: string; line: number }[] = [];
  const flushChanges = () => {
    if (!file) return;
    const count = Math.max(removed.length, added.length);
    for (let i = 0; i < count; i++) {
      const before = removed[i], after = added[i];
      const kind = before && after ? "change" : before ? "remove" : "add";
      file.rows.push({ ...(before ? { before: before.text, oldLine: before.line } : {}), ...(after ? { after: after.text, newLine: after.line } : {}), kind });
      if (after) file.added++;
      if (before) file.removed++;
    }
    removed = []; added = [];
  };
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flushChanges();
      file = { path: knownFiles[files.length] ?? "Unknown file", rows: [], added: 0, removed: 0 };
      files.push(file); inHunk = false;
      continue;
    }
    if (!file) continue;
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4);
      const target = raw === "/dev/null" ? "" : raw.startsWith("b/") ? raw.slice(2) : raw.replace(/^"|"$/g, "");
      if (target && knownFiles.includes(target)) file.path = target;
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { flushChanges(); file.rows.push({ kind: "hunk", hunk: line.slice(3) }); oldLine = Number(hunk[1]); newLine = Number(hunk[2]); inHunk = true; continue; }
    if (!inHunk || line.startsWith("\\")) continue;
    if (line.startsWith("-")) { removed.push({ text: line.slice(1), line: oldLine++ }); continue; }
    if (line.startsWith("+")) { added.push({ text: line.slice(1), line: newLine++ }); continue; }
    flushChanges();
    if (line.startsWith(" ")) file.rows.push({ before: line.slice(1), after: line.slice(1), oldLine: oldLine++, newLine: newLine++, kind: "context" });
    else inHunk = false;
  }
  flushChanges();
  return files;
}

/** The one-column reading order of a file's rows: a changed pair becomes the removed line, then the added one. */
export function unifiedRows(rows: SplitRow[]): UniRow[] {
  const out: UniRow[] = [];
  for (const r of rows) {
    if (r.kind === "hunk") out.push({ kind: "hunk", text: r.hunk ?? "" });
    else if (r.kind === "context") out.push({ kind: "ctx", text: r.after ?? "", line: r.newLine, side: "after" });
    else {
      if (r.before !== undefined) out.push({ kind: "del", text: r.before, line: r.oldLine, side: "before" });
      if (r.after !== undefined) out.push({ kind: "add", text: r.after, line: r.newLine, side: "after" });
    }
  }
  return out;
}

/** Each file's own part of a git diff (from its "diff --git" line), in the same order as splitDiff's files. Every part ends with a newline. */
export function diffSections(diff: string): string[] {
  const out: string[] = [];
  let cur: string[] | null = null;
  for (const line of diff.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("diff --git ")) { if (cur) out.push(cur.join("\n") + "\n"); cur = [line]; }
    else if (cur) cur.push(line);
  }
  if (cur) out.push(cur.join("\n") + "\n");
  return out;
}

export type FileChange = "new" | "changed" | "same";
/** How each file of a revision compares with the revision before it, and which files that one changed but this one no longer does. */
export function compareRevisions(current: { path: string; text: string }[], previous: { path: string; text: string }[]): { status: Map<string, FileChange>; dropped: string[] } {
  const before = new Map(previous.map((f) => [f.path, f.text]));
  const status = new Map<string, FileChange>();
  for (const f of current) status.set(f.path, !before.has(f.path) ? "new" : before.get(f.path) === f.text ? "same" : "changed");
  const now = new Set(current.map((f) => f.path));
  return { status, dropped: previous.map((f) => f.path).filter((p) => !now.has(p)) };
}

/** A short fingerprint of a text (FNV-1a), to notice when a file's changes are different from the ones you marked as viewed. */
export function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0") + text.length.toString(16);
}

const baseName =(u: string) => decodeURIComponent((u.split(/[?#]/)[0] ?? "").split("/").pop() ?? "").toLowerCase();
/**
 * The agent writes `![caption](file.svg)` in its explanation, naming a file it attached. Point those at the attachment so the image appears
 * exactly where the document puts it. Returns the rewritten document and which attachments it used.
 */
export function embedAttachments(md: string, attachments: ReviewAttachment[]): { text: string; used: Set<string> } {
  const used = new Set<string>();
  const byName = new Map(attachments.filter((a) => a.kind === "image").map((a) => [a.name.toLowerCase(), a]));
  const text = md.replace(/!\[([^\]\n]*)\]\(<?([^)\s>]+)>?((?:\s+"[^"]*")?)\)/g, (whole, alt: string, url: string, title: string) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")) return whole;
    const att = byName.get(baseName(url));
    if (!att) return whole;
    used.add(att.id);
    return `![${alt}](doroko-image:attachment/${att.id}${title})`;
  });
  return { text, used };
}
/** The document without its first heading when that heading is already the page title. */
export function withoutTitleHeading(md: string, title: string): string {
  if (titleFromExplanation(md) !== title) return md;
  const lines = md.split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() !== "");
  return i >= 0 && /^#{1,3}\s/.test(lines[i]!.trim()) ? lines.slice(i + 1).join("\n").replace(/^\s+/, "") : md;
}

