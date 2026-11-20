// Types shared by the workspace screens (Files, Git, viewers).
export type Entry = { path: string; index: string; worktree: string; orig?: string; untracked?: boolean; conflict?: boolean };
export type Op = "merge" | "revert" | "cherry-pick" | "rebase";
export type Status = { branch: string; oid: string; upstream: string; ahead: number; behind: number; hasRemote?: boolean; op?: Op | null; entries: Entry[] };
export type Commit = { hash: string; author: string; at: number; subject: string; refs: string };
export type Branch = { name: string; current: boolean; upstream: string; oid: string; remote: boolean };
export type GitRemote = { name: string; githubRepo: string | null; host?: string };
export type Submodule = { path: string; host: string; githubRepo: string | null; branch: string; state: "ready" | "uninitialized" | "changed" | "conflict"; commit: string; nested: number };
export type Stash = { index: number; at: number; message: string };
export type Tag = { name: string; hash: string; at: number; subject: string; annotated: boolean };
/** Runs a device operation with a toast and a status refresh. Resolves to the result, or null if it failed. */
export type Run = (label: string, method: string, params?: Record<string, unknown>) => Promise<any | null>;

/** The one-letter state of a changed file, for badges. */
export const letterOf = (e: Entry) => (e.conflict ? "U" : e.untracked ? "?" : e.worktree !== "." ? e.worktree : e.index);
export const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : undefined);
export const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
export const isImage = (p: string) => IMAGE_RE.test(p);
