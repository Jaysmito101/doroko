/**
 * Side threads open beside a conversation, one column each: a thread opened inside a side thread gets the next column, so the way down stays
 * in view. The open ones are a path from the conversation down (`a.b.c` in the address). What was open under each thread is remembered while
 * the page lives: opening another thread in one column swaps everything after it, and coming back brings that branch back.
 */
const HEX16 = /^[0-9a-f]{16}$/;
export const MAX_COLUMNS = 8;
/** A path from the address or from storage. A single id is one too: the columns above it are filled in once its parent is known (`placed`). */
export const parsePath = (v: string | null | undefined, main: string): string[] => [...new Set((v ?? "").split(".").filter((x) => HEX16.test(x) && x !== main))].slice(0, MAX_COLUMNS);
export const pathText = (path: string[]) => path.join(".");

export type Kept = Map<string, string>;
/** Remember what is open under what. */
export function keep(kept: Kept, main: string, path: string[]) { path.forEach((id, i) => kept.set(i ? path[i - 1]! : main, id)); }
/** What was open below a thread when it was last in view. */
function trail(kept: Kept, id: string, above: string[]): string[] {
  const out: string[] = [];
  for (let next = kept.get(id); next && !out.includes(next) && !above.includes(next) && next !== id; next = kept.get(next)) out.push(next);
  return out;
}
/** Open `id` from `parent`: it replaces what was open there, and brings its own branch back. One that is open already stays where it is. */
export function opened(kept: Kept, main: string, path: string[], id: string, parent?: string): string[] {
  if (id === main || path.includes(id)) return path;
  const at = parent === undefined || parent === main ? 0 : path.indexOf(parent) + 1, above = at || parent === main ? path.slice(0, at) : [];
  return [...above, id, ...trail(kept, id, [main, ...above])].slice(-MAX_COLUMNS);
}
/** Close a column and what was opened from it. The columns after it come back when it is opened again. */
export function closed(kept: Kept, main: string, path: string[], id: string): string[] {
  const i = path.indexOf(id);
  if (i < 0) return path;
  kept.delete(i ? path[i - 1]! : main);
  return path.slice(0, i);
}
/** A column turned out to belong to `parent`: put that one before it when it is not. */
export function placed(main: string, path: string[], id: string, parent: string): string[] {
  const i = path.indexOf(id);
  if (i < 0 || parent === id || (i ? path[i - 1] : main) === parent) return path;
  if (parent === main) return path.slice(i);
  const p = path.indexOf(parent);
  return p > i ? path : [...(p >= 0 ? path.slice(0, p) : []), parent, ...path.slice(i)].slice(-MAX_COLUMNS);
}

export const MAIN_MIN = 360, COLUMN_MIN = 320;
/** How wide `n` columns are in `total` pixels: as the person set them, else even. `view`: the room they get; when they need more, they scroll in it. */
export function fitColumns(total: number, n: number, set: number[] = []): { widths: number[]; view: number } {
  if (!n) return { widths: [], view: 0 };
  const even = n === 1 ? Math.min(total * 0.48, 680) : Math.min((total * 0.68) / n, 560), room = Math.max(COLUMN_MIN, total - MAIN_MIN);
  let widths = Array.from({ length: n }, (_, i) => Math.max(COLUMN_MIN, set[i] || even));
  const over = widths.reduce((a, b) => a + b, 0) - room, spare = widths.reduce((a, w) => a + w - COLUMN_MIN, 0);
  if (over > 0) widths = widths.map((w) => w - (spare ? ((w - COLUMN_MIN) / spare) * Math.min(over, spare) : 0));
  widths = widths.map(Math.floor);
  return { widths, view: Math.min(room, widths.reduce((a, b) => a + b, 0)) };
}
/** Move the left edge of column `i` by `by` pixels (to the left is wider): the column before it gives or takes the room; the first one shares with the conversation. */
export function dragged(widths: number[], i: number, by: number, room: number): number[] {
  const w = [...widths], others = w.reduce((a, b, k) => k === i ? a : a + b, 0);
  const most = i ? w[i - 1]! - COLUMN_MIN : Math.max(0, room - others - w[0]!), d = Math.max(COLUMN_MIN - w[i]!, Math.min(by, most));
  w[i]! += d; if (i) w[i - 1]! -= d;
  return w;
}
