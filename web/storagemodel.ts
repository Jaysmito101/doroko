// Pure rules for the Storage panel (no UI imports, so they can be unit-tested).

export type WorktreeInfo = {
  token: string; canDelete: boolean; deleteBlockReason?: string; bytes: number;
  run?: { state: string }; patch?: { state: string };
};

/**
 * Whether a Doroko worktree can go, and why, in words. Every agent session deletes and recreates its worktree, and a rework re-applies
 * the saved diff, so a worktree that is not in use holds nothing Doroko needs: the patch, its attachments and its history are saved
 * elsewhere. The only thing that blocks deletion is the daemon saying the folder is in use right now.
 */
export function worktreeVerdict(t: WorktreeInfo): { free: boolean; why: string } {
  if (!t.canDelete) return { free: false, why: t.deleteBlockReason || "In use right now." };
  if (!t.run) return { free: true, why: "Its run was deleted; nothing uses this folder." };
  if (/^approved-/.test(t.token)) return { free: true, why: "Left over from approving a patch; the branch already has the changes." };
  if (!t.patch) return { free: true, why: "No saved patch uses this folder." };
  if (t.patch.state === "approved") return { free: true, why: "The patch is approved; its branch has the changes." };
  if (t.patch.state === "rejected") return { free: true, why: "The patch was rejected." };
  if (["stopped", "completed"].includes(t.run.state)) return { free: true, why: "The run has ended; the patch is saved." };
  return { free: true, why: "The patch and its history are saved; the agent recreates this folder if it works on it again." };
}

export function diskSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes, unit = -1;
  do { value /= 1024; unit++; } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** Share of `total` as a CSS width, never below a visible sliver for a non-empty part. */
export const share = (part: number, total: number) => (total > 0 && part > 0 ? `${Math.max(1.5, (part / total) * 100).toFixed(2)}%` : "0%");
