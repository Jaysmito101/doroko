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

// Which folders are open in an agent's files, remembered per agent in this browser only.
type Store = Pick<Storage, "getItem" | "setItem">;
const foldersKey = (persona: string) => "doroko-room-open-" + persona, browser = () => { try { return globalThis.localStorage as Store | undefined; } catch { return undefined; } };
export function openFolders(persona: string, store = browser()): string[] {
  try { const v = JSON.parse(store?.getItem(foldersKey(persona)) ?? "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; }
}
/** `was` with one folder opened or closed, also kept for next time. */
export function flipFolder(persona: string, was: string[], folder: string, store = browser()): string[] {
  const now = was.includes(folder) ? was.filter((f) => f !== folder) : [...was, folder];
  try { store?.setItem(foldersKey(persona), JSON.stringify(now)); } catch { /* private mode: not remembered */ }
  return now;
}
