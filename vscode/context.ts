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
export type Place = { uri: string; before: string; after: string };
export type Ghost = Place & { text: string; n: number };
/** Whether the person only typed on since then, and how many brackets or quotes the editor closed by itself after the cursor. Null: something else happened. */
export function typedOn(was: Place, now: Place): { typed: string; closed: number } | null {
  if (was.uri !== now.uri || !now.before.startsWith(was.before) || !now.after.endsWith(was.after)) return null;
  const more = now.after.slice(0, now.after.length - was.after.length), typed = now.before.slice(was.before.length);
  return (more && (!typed || !/^[)\]}'"`>]{1,4}$/.test(more))) ? null : { typed, closed: more.length };
}
/** What is left of a suggestion after the person typed a part of it, and how much after the cursor it replaces. Null when it no longer fits. */
export function rest(g: Ghost | undefined, now: Place): { text: string; over: number } | null {
  const on = g && typedOn(g, now);
  if (!on || !g!.text.startsWith(on.typed)) return null;
  const text = g!.text.slice(on.typed.length); let i = 0;
  for (const c of now.after.slice(0, on.closed)) { i = text.indexOf(c, i) + 1; if (!i) return null; }
  return { text, over: on.closed };
}
/** What differs between two texts, as one piece. */
export function hunk(a: string, b: string): { line: number; old: string[]; new: string[] } | null {
  if (a === b) return null;
  const x = a.split("\n"), y = b.split("\n"); let s = 0, e = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  return { line: s, old: x.slice(s, x.length - e), new: y.slice(s, y.length - e) };
}
/** What the person changed last, as it was and as it is. Changes close together in place and time are one. */
export class Edits {
  private now = new Map<string, string>(); private all: { file: string; from: string; to: string; line: number; at: number }[] = [];
  /** A file as it is before anything is changed. */
  see(file: string, text: string) { if (text.length <= 300_000) this.now.set(file, text); else this.now.delete(file); if (this.now.size > 40) this.now.delete(this.now.keys().next().value!); }
  note(file: string, line: number, text: string, at = Date.now()) {
    const from = this.now.get(file); this.see(file, text);
    if (from === undefined || from === text) return;
    const last = this.all[0];
    if (last?.file === file && Math.abs(last.line - line) <= 4 && at - last.at < 20_000) { last.to = text; last.line = line; last.at = at; }
    else { this.all.unshift({ file, from, to: text, line, at }); this.all.length = Math.min(this.all.length, 8); }
  }
  recent(most = 5, now = Date.now()): { file: string; text: string; at: number }[] {
    return this.all.filter((e) => now - e.at < 20 * 60_000).flatMap((e) => {
      const h = hunk(e.from, e.to); if (!h || h.old.length > 40 || h.new.length > 60) return [];
      return [{ file: e.file, at: e.at, text: [`line ${h.line + 1}`, ...h.old.map((l) => "- " + l), ...h.new.map((l) => "+ " + l)].join("\n").slice(0, 1200) }];
    }).slice(0, most);
  }
  get last() { return this.all[0]?.at ?? 0; }
}
/** How long to leave it alone after so many failures in a row. */
export const pauseAfter = (failures: number) => failures ? Math.min(10 * 60_000, 15_000 * 2 ** (failures - 1)) : 0;
