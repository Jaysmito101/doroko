import type { RoomFile } from "../shared/desk.ts";

/** Files as rows of a tree: folders first, each by name. `count`: all files in a folder, however deep. */
export type TreeRow = { depth: number; name: string; path: string } & ({ file: RoomFile } | { count: number; open: boolean });
export function treeRows(files: RoomFile[], isOpen: (folder: string) => boolean): TreeRow[] {
  const order = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
  const walk = (list: RoomFile[], base: string, depth: number): TreeRow[] => {
    const folders = new Map<string, RoomFile[]>(), own: RoomFile[] = [];
    for (const f of list) { const rest = f.path.slice(base.length), cut = rest.indexOf("/"); if (cut < 0) own.push(f); else folders.set(rest.slice(0, cut), [...(folders.get(rest.slice(0, cut)) ?? []), f]); }
    return [
      ...[...folders].sort((a, b) => order(a[0], b[0])).flatMap(([name, inside]): TreeRow[] => { const path = base + name, open = isOpen(path); return [{ depth, name, path, count: inside.length, open }, ...(open ? walk(inside, path + "/", depth + 1) : [])]; }),
      ...own.map((file): TreeRow => ({ depth, name: file.path.slice(base.length), path: file.path, file })).sort((a, b) => order(a.name, b.name)),
    ];
  };
  return walk(files, "", 0);
}
