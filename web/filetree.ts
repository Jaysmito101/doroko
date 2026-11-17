/** Turns a flat list of changed files into the rows of an optional folder tree (single-child folder chains are joined: "src/web"). */
export type TreeRow<T> =
  | { kind: "dir"; key: string; name: string; depth: number; files: T[]; open: boolean }
  | { kind: "file"; item: T; name: string; depth: number };

type Node<T> = { dirs: Map<string, Node<T>>; files: { name: string; item: T }[] };

export function treeRows<T>(items: T[], pathOf: (t: T) => string, collapsed: Set<string>, scope = ""): TreeRow<T>[] {
  const root: Node<T> = { dirs: new Map(), files: [] };
  for (const item of items) {
    const parts = pathOf(item).split("/");
    let node = root;
    for (const d of parts.slice(0, -1)) {
      if (!node.dirs.has(d)) node.dirs.set(d, { dirs: new Map(), files: [] });
      node = node.dirs.get(d)!;
    }
    node.files.push({ name: parts[parts.length - 1]!, item });
  }
  const all = (n: Node<T>): T[] => [...[...n.dirs.values()].flatMap(all), ...n.files.map((f) => f.item)];
  const out: TreeRow<T>[] = [];
  const walk = (n: Node<T>, prefix: string, depth: number) => {
    for (const [dname, child0] of [...n.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
      let child = child0, name = dname, path = prefix + dname;
      while (child.files.length === 0 && child.dirs.size === 1) { // a folder with only one folder inside
        const [next, nextNode] = [...child.dirs][0]!;
        name += "/" + next; path += "/" + next; child = nextNode;
      }
      const key = scope + path;
      const open = !collapsed.has(key);
      out.push({ kind: "dir", key, name, depth, files: all(child), open });
      if (open) walk(child, path + "/", depth + 1);
    }
    for (const f of [...n.files].sort((a, b) => a.name.localeCompare(b.name))) out.push({ kind: "file", item: f.item, name: f.name, depth });
  };
  walk(root, "", 0);
  return out;
}
