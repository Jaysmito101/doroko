// Parsing and resolving git conflict markers. Pure string logic (no I/O) so it can be tested hard: resolving a conflict rewrites a file.
//
//   <<<<<<< HEAD            ours
//   ...ours...
//   ||||||| base            (only with merge.conflictStyle=diff3)
//   ...base...
//   =======
//   ...theirs...
//   >>>>>>> branch          theirs

export type Choice = "ours" | "theirs" | "both";
export type Seg =
  | { kind: "text"; text: string }
  | { kind: "conflict"; ours: string; theirs: string; base?: string; oursLabel: string; theirsLabel: string };

/** Lines including their terminators, so CRLF/LF and a missing final newline survive a round trip. */
const lines = (text: string) => text.split(/(?<=\n)/).filter((l) => l.length);
const isMarker = (l: string, mark: string) => l.startsWith(mark) && (l.length === mark.length || /[ \t\r\n]/.test(l[mark.length]!));
const label = (l: string, mark: string) => l.slice(mark.length).trim();

/**
 * Splits text into plain and conflicted segments. `malformed` is set (and everything is returned as one text segment) when a
 * marker is unterminated, in which case the caller must not try to resolve by blocks.
 */
export function parseConflicts(text: string): { segs: Seg[]; count: number; malformed: boolean } {
  const segs: Seg[] = [];
  let plain = "";
  let state: 0 | 1 | 2 | 3 = 0;
  let ours = "", base = "", theirs = "", oursLabel = "", baseSeen = false;
  for (const l of lines(text)) {
    if (state === 0) {
      if (isMarker(l, "<<<<<<<")) { if (plain) { segs.push({ kind: "text", text: plain }); plain = ""; } state = 1; ours = base = theirs = ""; baseSeen = false; oursLabel = label(l, "<<<<<<<"); }
      else plain += l;
    } else if (state === 1) {
      if (isMarker(l, "|||||||")) { state = 2; baseSeen = true; }
      else if (l.replace(/[\r\n]+$/, "") === "=======") state = 3;
      else ours += l;
    } else if (state === 2) {
      if (l.replace(/[\r\n]+$/, "") === "=======") state = 3; else base += l;
    } else if (isMarker(l, ">>>>>>>")) {
      segs.push({ kind: "conflict", ours, theirs, ...(baseSeen ? { base } : {}), oursLabel, theirsLabel: label(l, ">>>>>>>") });
      state = 0;
    } else theirs += l;
  }
  if (state !== 0) return { segs: [{ kind: "text", text }], count: 0, malformed: true };
  if (plain) segs.push({ kind: "text", text: plain });
  return { segs, count: segs.filter((s) => s.kind === "conflict").length, malformed: false };
}

/** Builds the resolved file text. `choices` has one entry per conflict, in order. "both" keeps ours then theirs. */
export function applyChoices(segs: Seg[], choices: Choice[]): string {
  const n = segs.filter((s) => s.kind === "conflict").length;
  if (choices.length !== n) throw new Error(`expected ${n} choice${n === 1 ? "" : "s"}, got ${choices.length}`);
  let i = 0, out = "";
  for (const s of segs) {
    if (s.kind === "text") { out += s.text; continue; }
    const c = choices[i++]!;
    if (c === "ours") out += s.ours;
    else if (c === "theirs") out += s.theirs;
    else if (c === "both") {
      const eol = /\r\n$/.test(s.ours) ? "\r\n" : "\n";
      out += s.ours + (s.ours && !/\n$/.test(s.ours) ? eol : "") + s.theirs;
    } else throw new Error("choice must be ours, theirs or both");
  }
  return out;
}

/** Does this text still contain an unresolved conflict marker line? (Used to refuse staging a half-resolved file.) */
export const hasMarkers = (text: string) => lines(text).some((l) => isMarker(l, "<<<<<<<") || isMarker(l, ">>>>>>>") || l.replace(/[\r\n]+$/, "") === "=======");
