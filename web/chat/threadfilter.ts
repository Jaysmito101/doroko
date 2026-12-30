import type { TreeNode } from "../../shared/agentchat.ts";
import type { PersonaRef } from "../../shared/persona.ts";

/** Which threads the panel shows (threadmap.tsx). */
export const SHOWS = { all: "All", ask: "Needs you", new: "New", run: "Working", open: "Open", done: "Resolved" } as const;
export type Show = keyof typeof SHOWS;
export type Sort = "tree" | "latest" | "replies";
export type Pick = { show: Show; who: string; sort: Sort; searching: boolean; closed: Set<string> };
export type Row = { n: TreeNode; /** Not asked for itself: only there because a thread inside it is. */ way?: true; /** How many threads are folded away in it. */ folded?: number; /** Has threads of its own here. */ up?: true };

export const lastAt = (n: TreeNode) => n.at ?? n.updatedAt;
const fits: Record<Show, (n: TreeNode, isNew: (n: TreeNode) => boolean) => boolean> = {
  all: () => true, ask: (n) => !!n.waiting, new: (n, isNew) => isNew(n), run: (n) => n.running && !n.waiting, open: (n) => !n.resolved, done: (n) => !!n.resolved,
};
/** How many threads each choice would show. */
export function countShows(nodes: TreeNode[], isNew: (n: TreeNode) => boolean): Record<Show, number> {
  return Object.fromEntries((Object.keys(SHOWS) as Show[]).map((s) => [s, nodes.filter((n) => fits[s](n, isNew)).length])) as Record<Show, number>;
}
/** Every agent that wrote in one of them, by name. */
export const everyone = (nodes: TreeNode[]): PersonaRef[] =>
  [...new Map(nodes.flatMap((n) => n.people ?? []).map((p) => [p.id, p])).values()].sort((a, b) => a.name.localeCompare(b.name));

/** The rows to draw. As a tree, a thread keeps the ones above it so that its place is clear; in any other order it stands alone. */
export function rowsOf(nodes: TreeNode[], p: Pick, isNew: (n: TreeNode) => boolean): Row[] {
  const wanted = nodes.filter((n) => (!p.searching || n.match) && fits[p.show](n, isNew) && (!p.who || n.people?.some((x) => x.id === p.who)));
  if (p.sort !== "tree") return wanted.sort((a, b) => p.sort === "replies" ? b.turns - a.turns || lastAt(b) - lastAt(a) : lastAt(b) - lastAt(a)).map((n) => ({ n }));
  const byId = new Map(nodes.map((n) => [n.id, n])), want = new Set(wanted.map((n) => n.id)), shown = new Set<string>(), up = new Set<string>();
  for (const n of wanted) for (let at: TreeNode | undefined = n; at && !shown.has(at.id); at = byId.get(at.parent ?? "")) { shown.add(at.id); if (at.parent) up.add(at.parent); }
  const out: Row[] = [], folds = !p.searching; let under: { depth: number; row: Row } | undefined; // nodes come parents first
  for (const n of nodes) {
    if (!shown.has(n.id)) continue;
    if (under && n.depth > under.depth) { if (want.has(n.id)) under.row.folded = (under.row.folded ?? 0) + 1; continue; }
    under = undefined;
    const row: Row = { n, ...(want.has(n.id) ? {} : { way: true as const }), ...(up.has(n.id) ? { up: true as const } : {}) };
    out.push(row);
    if (folds && p.closed.has(n.id) && row.up) under = { depth: n.depth, row };
  }
  return out;
}
