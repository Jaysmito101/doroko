// Shared by the dashboard diff viewer and the agent's patch walkthroughs.

export type Line = {
  kind: "ctx" | "add" | "del" | "meta"; text: string; o?: number; n?: number;
  hl?: [number, number]; // changed span [start, end) inside `text`, set for paired removed/added lines
};
export type Hunk = { header: string; lines: Line[] };
export type FileDiff = { path: string; oldPath: string; status: string; adds: number; dels: number; binary: boolean; hunks: Hunk[] };

const MAX_INTRALINE_LEN = 400; // very long lines are not worth highlighting (and keep this O(n))
const MAX_INTRALINE_LINES = 4000;

const isWord = (c: string | undefined) => !!c && /[A-Za-z0-9_$]/.test(c);

/**
 * Within one removed/added pair, find the span that actually changed: strip the common prefix and suffix, then snap
 * outwards to whole words so the highlight reads naturally ("demo" -> "demo-app-v2" highlights the new tail, not letters).
 * Lines that share little are left alone (the line colour already says "replaced").
 */
function markPair(a: Line, b: Line) {
  const x = a.text, y = b.text;
  if (x === y || x.length > MAX_INTRALINE_LEN || y.length > MAX_INTRALINE_LEN) return;
  const max = Math.min(x.length, y.length);
  let start = 0;
  while (start < max && x[start] === y[start]) start++;
  let suffix = 0;
  while (suffix < max - start && x[x.length - 1 - suffix] === y[y.length - 1 - suffix]) suffix++;
  if (isWord(x[start - 1]) && (isWord(x[start]) || isWord(y[start]))) while (start > 0 && isWord(x[start - 1])) start--; // snap start to a word boundary
  let xEnd = x.length - suffix, yEnd = y.length - suffix;
  while (suffix > 0 && isWord(x[xEnd]) && (isWord(x[xEnd - 1]) || isWord(y[yEnd - 1]))) { xEnd++; yEnd++; suffix--; } // snap end forward
  if (start === 0 && xEnd === x.length && yEnd === y.length) return;                        // whole line replaced: nothing finer to say
  if (Math.max(xEnd - start, yEnd - start) > 0.7 * Math.max(x.length, y.length)) return;   // too different to be a useful highlight
  if (xEnd > start) a.hl = [start, xEnd];
  if (yEnd > start) b.hl = [start, yEnd];
}

/** Pairs each run of removed lines with the run of added lines that follows it (index by index) and marks the changed spans. */
export function markIntraline(lines: Line[]) {
  if (lines.length > MAX_INTRALINE_LINES) return;
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind !== "del") { i++; continue; }
    const dels: Line[] = [], adds: Line[] = [];
    while (lines[i]?.kind === "del") dels.push(lines[i++]!);
    while (lines[i]?.kind === "add") adds.push(lines[i++]!);
    for (let k = 0; k < Math.min(dels.length, adds.length); k++) markPair(dels[k]!, adds[k]!);
  }
}

/** Parses `git diff` unified output. Pure string handling; the result is rendered as text nodes only. */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let f: FileDiff | null = null, h: Hunk | null = null, o = 0, n = 0;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
      f = { path: m?.[2] ?? raw.slice(11), oldPath: m?.[1] ?? "", status: "modified", adds: 0, dels: 0, binary: false, hunks: [] };
      files.push(f); h = null; continue;
    }
    if (!f) continue;
    if (raw.startsWith("new file mode")) f.status = "added";
    else if (raw.startsWith("deleted file mode")) f.status = "deleted";
    else if (raw.startsWith("rename from ")) { f.status = "renamed"; f.oldPath = raw.slice(12); }
    else if (raw.startsWith("Binary files") || raw.startsWith("Binary or large")) f.binary = true;
    else if (raw.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
      o = m ? +m[1]! : 0; n = m ? +m[2]! : 0;
      h = { header: raw, lines: [] }; f.hunks.push(h);
    } else if (h) {
      if (raw.startsWith("+")) { h.lines.push({ kind: "add", text: raw.slice(1), n: n++ }); f.adds++; }
      else if (raw.startsWith("-")) { h.lines.push({ kind: "del", text: raw.slice(1), o: o++ }); f.dels++; }
      else if (raw.startsWith(" ")) h.lines.push({ kind: "ctx", text: raw.slice(1), o: o++, n: n++ });
      else if (raw.startsWith("\\")) h.lines.push({ kind: "meta", text: raw });
    }
  }
  for (const file of files) for (const hunk of file.hunks) markIntraline(hunk.lines);
  return files;
}
