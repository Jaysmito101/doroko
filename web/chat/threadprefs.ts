import { SHOWS, type Show, type Sort } from "./threadfilter.ts";

export const THREAD_SORTS: { value: Sort; label: string }[] = [
  { value: "tree", label: "As a tree" },
  { value: "latest", label: "Latest first" },
  { value: "replies", label: "Most replies" },
];
export const THREAD_CONTROLS_KEY = "doroko-threads-controls";
const SORT_KEY = "doroko-threads-sort";
const SORT_DEFAULT: Sort = "tree";

export type ThreadControls = { q: string; show: Show; who: string; sort: Sort };
type ReadStore = Pick<Storage, "getItem">;
type WriteStore = Pick<Storage, "setItem">;

const defaults = (): ThreadControls => ({ q: "", show: "all", who: "", sort: SORT_DEFAULT });
const browserStorage = (): Storage | undefined => { try { return globalThis.localStorage; } catch { return undefined; } };
const isShow = (value: unknown): value is Show => typeof value === "string" && Object.keys(SHOWS).includes(value);
const isSort = (value: unknown): value is Sort => typeof value === "string" && THREAD_SORTS.some((s) => s.value === value);

/** Read the browser-local Threads controls, keeping only values the current sheet can offer. */
export function readThreadControls(people: readonly string[] = [], storage: ReadStore | undefined = browserStorage()): ThreadControls {
  if (!storage) return defaults();
  try {
    let value: unknown;
    const raw = storage.getItem(THREAD_CONTROLS_KEY);
    if (raw) { try { value = JSON.parse(raw); } catch { /* use defaults for the damaged record */ } }
    const saved = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const oldSort = storage.getItem(SORT_KEY);
    return {
      q: typeof saved.q === "string" ? saved.q.slice(0, 100) : "",
      show: isShow(saved.show) ? saved.show : "all",
      who: typeof saved.who === "string" && people.includes(saved.who) ? saved.who : "",
      sort: isSort(saved.sort) ? saved.sort : isSort(oldSort) ? oldSort : SORT_DEFAULT,
    };
  } catch { return defaults(); }
}

/** Persist only the four visible controls; localStorage may be disabled in private browsing. */
export function writeThreadControls(controls: ThreadControls, storage: WriteStore | undefined = browserStorage()) {
  try {
    storage?.setItem(THREAD_CONTROLS_KEY, JSON.stringify({
      q: controls.q.slice(0, 100), show: controls.show, who: controls.who, sort: controls.sort,
    }));
  } catch { /* private mode */ }
}
