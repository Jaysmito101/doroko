/**
 * A patch is named after what it does, taken from the review document the agent writes (explanation.md): its first heading, or failing
 * that its first sentence. Never from the prompt that started the work, so a list of patches reads as a list of changes.
 */
const MAX_TITLE = 90;

/** Strip markdown that has no place in a one-line title: emphasis, code ticks, links, images, list markers. */
function plain(s: string): string {
  return s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]+/g, "")
    .replace(/^[>\s]*(?:[-+*]|\d+[.)])\s+/, "")
    .replace(/<[^>]*>/g, "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cut(s: string): string {
  if (s.length <= MAX_TITLE) return s;
  const at = s.lastIndexOf(" ", MAX_TITLE - 1);
  return s.slice(0, at > 40 ? at : MAX_TITLE - 1).replace(/[\s,;:.-]+$/, "") + "…";
}

/** The title the explanation gives its patch, or null if it gives none. */
export function titleFromExplanation(markdown: string): string | null {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let fenced = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced || !line) continue;
    const heading = /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const t = plain(heading[1]!);
      if (t && !/[\p{L}\p{N}]/u.test(t)) continue; // punctuation only
      // a generic heading ("Explanation", "Summary") says nothing about the change: keep looking
      if (t && !/^(explanation|summary|overview|review|patch|description|changes?|what this patch does)$/i.test(t)) return cut(t);
      continue;
    }
    break; // the first real paragraph: stop looking for a heading
  }
  // no usable heading: the first sentence of the first paragraph
  fenced = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced || !line || /^#{1,6}\s/.test(line) || /^(\||---|===)/.test(line)) continue;
    const t = plain(line);
    if (!t || !/[\p{L}\p{N}]/u.test(t)) continue; // nothing readable (a stray '#', a rule of symbols)
    const sentence = /^(.{12,}?[.!?])(\s|$)/.exec(t)?.[1] ?? t;
    return cut(sentence.replace(/[.!?]+$/, ""));
  }
  return null;
}
