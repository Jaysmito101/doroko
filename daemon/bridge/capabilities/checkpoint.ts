import { randomBytes } from "node:crypto";
import { changedSinceHead, checkTree, restoreTree, treeNow } from "../../worktree.ts";
import { ApiError, bad, spend, type Capability, type Session } from "../types.ts";
import { requireApproval } from "./ask.ts";

/**
 * Checkpoints: a named record of the whole workspace (tracked and untracked files, not ignored ones) that it can be put back to. Recorded in
 * git's object store without touching the repository's index, stash, branches or files (daemon/worktree.ts). Putting one back always asks
 * the person first; they can also do it from the checkpoint's card in the conversation.
 */
const list = (s: Session) => s.hooks.checkpoints?.() ?? [];
const one = (s: string) => s.replace(/[\r\n"]+/g, " ").slice(0, 80);
const fail = (e: unknown) => { if (e instanceof ApiError) throw e; throw bad((e as Error).message); };

export const checkpoint: Capability = {
  id: "checkpoint", base: "/checkpoint", section: "Where you are", title: "Checkpoints",
  modes: ["chat"],
  summary: "Save the workspace as a named checkpoint before a risky step, and put it back if the step goes wrong (the person approves that).",
  use: [
    "Right before something risky or wide: a big refactor, a codemod, a dependency upgrade, deleting or moving many files, trying an approach you may abandon.",
    "As a base for a review (review.request with since = the checkpoint id) to show only what changed after it.",
  ],
  avoid: ["Every small edit (each reply can already be undone as a whole).", "Instead of committing work the person wants to keep."],
  rules: [
    "A checkpoint records every file git would see (tracked and untracked), as it is on disk, without changing the repository (no commit, stash or branch). Ignored files (node_modules, build output) and secret files are not part of it.",
    "Restoring puts changed and deleted files back and removes files created since; ignored and secret files are left alone. The person approves each restore, and sees how many files it touches.",
    "Checkpoints belong to this conversation and stay usable for about two weeks (git cleans up unreferenced records after that).",
    "Needs a git repository. At most 10 checkpoints per reply.",
  ],
  related: ["review", "plan"],
  example: { action: "checkpoint.create", input: { name: "before the codemod" } },
  actions: [
    {
      name: "create", method: "POST", path: "",
      summary: "Save the workspace as it is now under a name.",
      input: [{ name: "name", type: "string", required: true, max: 80, desc: "What state this is (\"before the codemod\")." }],
      answer: `{"id", "name", "files": files that differ from the last commit}`,
      async run(s, i) {
        spend(s, "checkpoints", 10, "checkpoints");
        let tree: string, files: number;
        try { tree = await treeNow(s.cwd); files = await changedSinceHead(s.cwd, tree); } catch (e) { return fail(e); }
        const c = { k: "checkpoint" as const, id: randomBytes(8).toString("hex"), name: i.name, tree, at: Date.now(), files };
        s.hooks.checkpoint?.(c);
        s.logger?.info(`bridge: checkpoint ${c.id} saved in conversation ${s.thread ?? "-"}`);
        return { id: c.id, name: c.name, files };
      },
    },
    {
      name: "list", method: "GET", path: "",
      summary: "This conversation's checkpoints, oldest first.",
      answer: `{"checkpoints": [{"id", "name", "at", "files", "restoredAt"?}]}`,
      run(s) { return { checkpoints: list(s).map(({ id, name, at, files, restoredAt }) => ({ id, name, at, files, ...(restoredAt ? { restoredAt } : {}) })) }; },
    },
    {
      name: "restore", method: "POST", path: "/{id}/restore",
      summary: "Put the workspace back to a checkpoint (the person approves it first).",
      input: [{ name: "id", type: "id", required: true, in: "path", desc: "The checkpoint's id." }],
      answer: `{"restored": [...], "removed": [...], "skipped": [...]}`,
      async run(s, i) {
        const c = list(s).find((x) => x.id === i.id);
        if (!c) throw new ApiError(404, "no checkpoint with that id in this conversation (checkpoint.list)");
        try { await checkTree(s.cwd, c.tree); } catch (e) { return fail(e); }
        await requireApproval(s, `checkpoint:${c.id}:${s.used.get("restores") ?? 0}`,
          `Put the workspace back to the checkpoint "${one(c.name)}" (${new Date(c.at).toLocaleString()})?\n\nFiles changed since then go back to how they were, and files created since are deleted. Ignored files (like node_modules) and secret files are left alone.`,
          "The person did not allow restoring that checkpoint. Continue without it.");
        spend(s, "restores", 5, "restores");
        let r;
        try { r = await restoreTree(s.cwd, c.tree); } catch (e) { return fail(e); }
        s.hooks.checkpointRestored?.(c.id);
        s.logger?.info(`bridge: checkpoint ${c.id} restored (${r.restored.length} restored, ${r.removed.length} removed, ${r.skipped.length} skipped)`);
        return { restored: r.restored.slice(0, 200), removed: r.removed.slice(0, 200), skipped: r.skipped.slice(0, 200), ...(r.restored.length + r.removed.length > 400 ? { note: "lists cut at 200 each" } : {}) };
      },
    },
  ],
};
