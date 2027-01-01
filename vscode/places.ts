// What goes between the code and a chat. No VS Code in here, so it can be tested by itself.
import { isAbsolute, relative, resolve } from "node:path";

const ci = process.platform === "win32" || process.platform === "darwin";
export const same = (a: string, b: string) => { const [x, y] = [resolve(a), resolve(b)]; return ci ? x.toLowerCase() === y.toLowerCase() : x === y; };
export function inside(root: string, file: string): string | null {
  const r = ci ? relative(root.toLowerCase(), file.toLowerCase()) : relative(root, file);
  return !r || r.startsWith("..") || isAbsolute(r) ? null : file.slice(file.length - r.length).replaceAll("\\", "/");
}
/** A file as an agent names it, such as src/a.ts:12 or src/a.ts:12-20. */
export function parseRef(raw: string): { path: string; line?: number } | null {
  const m = /^(.+?)(?::(\d{1,7})(?:[:-]\d{1,7})?)?$/.exec(raw.trim().replaceAll("\\", "/").replace(/^\.\//, ""));
  if (!m || m[1]!.length > 400 || /[\x00-\x1f\x7f]/.test(m[1]!)) return null;
  return { path: m[1]!, ...(m[2] ? { line: Number(m[2]) } : {}) };
}
/** The full path of it, if it is in this folder. */
export function fileIn(root: string, raw: string): { file: string; line?: number } | null {
  const r = parseRef(raw);
  if (!r) return null;
  const file = resolve(root, r.path);
  return inside(root, file) ? { file, ...(r.line ? { line: r.line } : {}) } : null;
}
const MOST = 4000;
/** What goes into the message box for a selection. A long one is only named: the agent reads it itself. */
export function quote(path: string, lang: string, text: string, from: number, to: number): string {
  const where = `${path}:${from === to ? from : `${from}-${to}`}`;
  if (!text.trim() || text.length > MOST) return where + "\n\n";
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${where}\n${fence}${/^[\w+#-]{1,30}$/.test(lang) ? lang : ""}\n${text.replace(/\n$/, "")}\n${fence}\n\n`;
}
