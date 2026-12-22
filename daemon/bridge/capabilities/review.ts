import { ASK_LIMITS as A } from "../../../shared/asks.ts";
import { refName, relPath } from "../../../shared/rpc.ts";
import { runGit } from "../../git.ts";
import { checkTree, diffTrees, headTree, treeNow } from "../../worktree.ts";
import { ApiError, bad, type Capability, type Session } from "../types.ts";
import { postStructured } from "./ask.ts";

/**
 * Review request: the agent asks the person to review its changes. Doroko takes the diff itself (from git, on this device: the agent cannot
 * show something other than what is on disk), shows it with syntax colours, and the person comments on lines, then approves or asks for
 * changes. The answer stays possible after the reply ends; it then starts the next message.
 */
const HEX16 = /^[0-9a-f]{16}$/;

/** Where the review starts from: the last commit, one of this conversation's checkpoints, or a commit. */
async function base(s: Session, since: string | undefined): Promise<{ tree: string; label: string }> {
  if (!since || since === "head") return { tree: await headTree(s.cwd), label: "the last commit" };
  if (HEX16.test(since)) {
    const c = s.hooks.checkpoints?.().find((x) => x.id === since);
    if (c) { await checkTree(s.cwd, c.tree); return { tree: c.tree, label: `checkpoint "${c.name}"` }; }
  }
  if (!refName(since)) throw bad(`"since" must be "head", a checkpoint id (checkpoint.list) or a commit`);
  const t = (await runGit(s.cwd, ["rev-parse", "--verify", "-q", "--end-of-options", `${since}^{tree}`], { allowFail: true })).trim();
  if (!/^[0-9a-f]{40,64}$/.test(t)) throw bad(`no commit or checkpoint "${since}" here`);
  return { tree: t, label: since };
}

/** Cut a diff that is too long at a file boundary, so every file shown is whole. */
function cut(diff: string, max: number): { diff: string; cut: boolean } {
  if (diff.length <= max) return { diff, cut: false };
  const end = diff.lastIndexOf("\ndiff --git ", max);
  return { diff: end > 0 ? diff.slice(0, end + 1) : diff.slice(0, max), cut: true };
}

export const review: Capability = {
  id: "review", base: "/review", section: "Reach the person", title: "Ask for a review",
  summary: "Show the person your changes as a diff (with syntax colours) to comment on line by line, then approve or ask for changes.",
  modes: ["chat"],
  use: [
    "After a substantial change, before you commit, push or build on it.",
    "When the person asked to see the changes, or a change is delicate (security, data, public API).",
  ],
  avoid: ["Trivial edits.", "Asking about a plan before you start: use plan."],
  rules: [
    "Doroko takes the diff from git on this device: the workspace as it is now (including new files not yet added) against the last commit, a checkpoint of this conversation, or a commit (\"since\"). Limit it with \"paths\". Secret files (.env, keys) are never shown.",
    `Diffs longer than ${A.diff} characters are cut at a file boundary (the answer says so): review in parts with "paths" then.`,
    "Comments come back as {file, line, side: \"before\" | \"after\", text}; \"after\" lines are line numbers in the new file.",
    "Waiting: review.request waits up to ~100 s, ask.wait keeps waiting. Or end your reply saying you are waiting for the review: the answer arrives as the next message.",
    "Needs a git repository. Counts toward the per-reply limit on questions.",
  ],
  related: ["plan", "checkpoint", "ask"],
  example: { action: "review.request", input: { title: "Session store migration", note: "The risky part is `migrate()` in db.ts." } },
  actions: [{
    name: "request", method: "POST", path: "",
    summary: "Show your changes for review and wait (up to ~100 s) for approval or comments.",
    input: [
      { name: "title", type: "string", required: true, max: A.title, desc: "What changed, in a few words." },
      { name: "note", type: "text", max: A.note, desc: "Markdown shown above the diff: what to look at, what you are unsure about." },
      { name: "since", type: "string", max: 200, desc: "\"head\" (default: against the last commit), a checkpoint id, or a commit." },
      { name: "paths", type: "string[]", maxItems: 50, max: 500, desc: "Only these files or folders (relative to the workspace)." },
      { name: "timeoutMinutes", type: "integer", min: 1, maxValue: 7 * 24 * 60, desc: "Stop waiting after this long (default 1 day)." },
      { name: "wait", type: "integer", min: 0, maxValue: 100, in: "query", desc: "Seconds to wait for the answer in this call (default 90)." },
    ],
    answer: `{"id", "status", "files", "truncated"?, "answer"?: {"decision": "approve" | "changes", "note"?, "comments": [{"file", "line", "side", "text"}]}, "summary"?}. "waiting": call ask.wait with the id.`,
    async run(s, i) {
      if (!s.hooks.ask) throw new ApiError(409, "Nobody is following this run live, so there is nobody to review this.");
      const paths: string[] = (i.paths ?? []).map((p: string) => { const r = relPath(p.replace(/\\/g, "/").replace(/^\.\/|\/$/g, "")); if (!r) throw bad(`"${p}" is not a path inside the workspace`); return r; });
      let from, now;
      try { from = await base(s, i.since); now = await treeNow(s.cwd); }
      catch (e) { if (e instanceof ApiError) throw e; throw bad((e as Error).message); }
      const d = await diffTrees(s.cwd, from.tree, now, paths);
      if (!d.diff.trim()) throw bad(`nothing changed since ${from.label}${paths.length ? " in those paths" : ""}`);
      const c = cut(d.diff, A.diff), truncated = c.cut || d.truncated;
      const files = d.files.slice(0, 2000);
      const r = await postStructured(s, {
        question: i.title, minutes: i.timeoutMinutes, wait: i.wait, notice: `Changes to review: ${i.title}`,
        extra: { kind: "review", title: i.title, diff: c.diff, files, ...(truncated ? { truncated: true } : {}), ...(i.note ? { markdown: i.note } : {}) },
      });
      return { ...r, since: from.label, files: files.length, ...(truncated ? { truncated: true } : {}) };
    },
  }],
};
