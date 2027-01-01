// What a suggestion gets to see beside the file, and when one makes sense. No VS Code in here, so it can be tested by itself.
const COMMON = new Set("const let var function return import export from class interface type string number boolean undefined null true false this self async await public private static void else for while with break case default switch throw catch finally try new".split(" "));
export const words = (text: string) => new Set((text.match(/[A-Za-z_$][\w$]{3,}/g) ?? []).filter((w) => !COMMON.has(w)));
/** The part of another file that has most in common with the code at the cursor. */
export function related(text: string, near: Set<string>, rows = 24): { from: number; text: string; score: number } | null {
  const lines = text.split(/\r?\n/), score = lines.map((l) => { let n = 0; for (const w of new Set(l.match(/[A-Za-z_$][\w$]{3,}/g) ?? [])) if (near.has(w)) n++; return n; });
  let sum = 0, best = 0, at = 0;
  for (let i = 0; i < lines.length; i++) { sum += score[i]! - (i >= rows ? score[i - rows]! : 0); if (sum > best) { best = sum; at = Math.max(0, i - rows + 1); } }
  return best >= 2 ? { from: at + 1, text: lines.slice(at, at + rows).join("\n"), score: best } : null;
}
/** Whether to ask by itself here: not in the middle of a word or line, and not where nothing was begun. */
export function goodSpot(before: string, after: string): boolean {
  const line = before.slice(before.lastIndexOf("\n") + 1), rest = after.split("\n", 1)[0]!.trim();
  if (rest && !/^[)\]};,'"`>:]+$/.test(rest)) return false;
  if (!before.trim()) return false;
  if (line.trim()) return line.trim().length > 1 && !/[;}]\s*$/.test(line);
  return /[{(\[:,>]\s*$|\*\/\s*$|(?:^|\n)[ \t]*(?:\/\/|#|--|\*)[^\n]*\n[ \t]*$|;\s*$/.test(before) && !/\n[ \t]*\n[ \t]*\n[ \t]*$/.test(before);
}
export type Ghost = { uri: string; before: string; after: string; text: string; n: number };
/** What is left of a suggestion after the person typed a part of it. Null when it no longer fits. */
export function rest(g: Ghost | undefined, uri: string, before: string, after: string): string | null {
  if (!g || g.uri !== uri || g.after !== after || !before.startsWith(g.before)) return null;
  const typed = before.slice(g.before.length);
  return g.text.startsWith(typed) ? g.text.slice(typed.length) : null;
}
/** The lines changed last, those close together as one. */
export class Edits {
  private all: { file: string; line: number; at: number }[] = [];
  note(file: string, line: number, now = Date.now()) {
    const i = this.all.findIndex((e) => e.file === file && Math.abs(e.line - line) <= 6);
    if (i >= 0) this.all.splice(i, 1);
    this.all.unshift({ file, line, at: now }); this.all.length = Math.min(this.all.length, 12);
  }
  /** Not those the file around the cursor shows anyway. */
  recent(here: { file: string; from: number; to: number }, most = 5, now = Date.now()) { return this.all.filter((e) => now - e.at < 30 * 60_000 && !(e.file === here.file && e.line >= here.from && e.line <= here.to)).slice(0, most); }
}
/** How long to leave it alone after so many failures in a row. */
export const pauseAfter = (failures: number) => failures ? Math.min(10 * 60_000, 15_000 * 2 ** (failures - 1)) : 0;
