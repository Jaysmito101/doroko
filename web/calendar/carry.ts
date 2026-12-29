import { CAL_LIMITS } from "../../shared/calendar.ts";
import { sharedRemote, type CarryHow, type CarryLook, type CarryResult } from "../../shared/carry.ts";
import { rpc } from "../api.ts";

export type Spot = { dev: string; ws: string; device: string };
const hex16 = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => x.toString(16).padStart(2, "0")).join("");

/** Send base64 text to a device in pieces; the id to name it by there. */
export async function uploadPieces(dev: string, data: string, tooLarge: string): Promise<string> {
  const upload = hex16(), total = Math.max(1, Math.ceil(data.length / CAL_LIMITS.chunk));
  if (total > 100) throw new Error(tooLarge);
  for (let seq = 0; seq < total; seq++) await rpc(dev, "chat.import.chunk", { upload, seq, total, data: data.slice(seq * CAL_LIMITS.chunk, (seq + 1) * CAL_LIMITS.chunk) });
  return upload;
}

export const lookAt = (at: Pick<Spot, "dev" | "ws">, other?: CarryLook) => rpc<CarryLook>(at.dev, "git.carry.look", { ws: at.ws, ...(other ? { branch: other.branch, commits: other.commits } : {}) });

/** What the two copies allow: a patch needs a commit both have, a temporary branch a remote both have. */
export const waysBetween = (from: CarryLook, to: CarryLook) => {
  const remote = from.repo && to.repo ? sharedRemote(from.remotes, to.remotes) : null;
  return { patch: !!to.base, branch: !!remote && !!from.commits.length && !!to.commits.length, remote, /** Commits the other copy does not have. */ missing: to.base ? from.commits.indexOf(to.base) : 0 };
};

/** Bring the files of one copy of a repository into another one. Throws with nothing changed there when it cannot. */
export async function carry(from: Spot, to: Spot, how: Exclude<CarryHow, "none">): Promise<CarryResult & { left?: string }> {
  const mine = await lookAt(from), there = await lookAt(to, mine), ways = waysBetween(mine, there);
  const into = { ws: to.ws, from: from.device.slice(0, 64), branch: mine.branch };
  if (how === "patch") {
    if (!there.base) throw new Error(`${to.device} has no commit in common with this one; use a temporary branch, or push and pull first`);
    const { data } = await rpc<{ data: string }>(from.dev, "git.carry.pack", { ws: from.ws, base: there.base });
    return rpc<CarryResult>(to.dev, "git.carry.apply", { ...into, base: there.base, upload: await uploadPieces(to.dev, data, "the changes are too large for a patch; use a temporary branch") });
  }
  if (!ways.remote) throw new Error("the two copies share no remote; use a patch");
  const { branch: temp, commit } = await rpc<{ branch: string; commit: string }>(from.dev, "git.carry.push", { ws: from.ws, remote: ways.remote.from });
  let left: string | undefined;
  const drop = () => rpc(from.dev, "git.carry.drop", { ws: from.ws, temp }).catch(() => { left = temp; });
  let done: CarryResult;
  try { done = await rpc<CarryResult>(to.dev, "git.carry.apply", { ...into, remote: ways.remote.to, temp, commit }); }
  catch (e) { await drop(); throw left ? new Error(`${(e as Error).message} (the temporary branch ${left} is still on the remote)`) : e; }
  await drop();
  return { ...done, ...(left ? { left } : {}) };
}

/** Clone a repository on a device and wait for it; the id of the new workspace there. */
export async function cloneThere(dev: string, url: string): Promise<string> {
  type Row = { id: string; name: string; state?: string };
  const list = () => rpc<Row[]>(dev, "ws.list"), before = new Set((await list()).map((w) => w.id));
  const job = await rpc<{ id: string; name: string }>(dev, "ws.clone", { url });
  for (let i = 0; i < 420; i++) { // a device gives a clone ten minutes
    await new Promise((r) => setTimeout(r, 1500));
    let rows: Row[];
    try { rows = await list(); } catch { continue; } // away for a moment: the clone goes on
    const state = rows.find((w) => w.id === job.id)?.state;
    if (state?.startsWith("error")) throw new Error(state.replace(/^error: /, "").replace(/^Cloning into .*?\.\.\.\s*/, "").replace(/^fatal: /, "").trim());
    const made = !state && rows.find((w) => !w.state && w.name === job.name && !before.has(w.id));
    if (made) return made.id;
  }
  throw new Error("it is taking too long; look under that device's workspaces later");
}

/** What the agent that takes over is told about the files. */
export const carriedText = (r: CarryResult, from: Spot) => [
  `The working files came along from ${from.device}: ${r.files} changed file${r.files === 1 ? "" : "s"}, uncommitted, on ${r.branch ? `the branch ${r.branch}` : "a detached HEAD"}.`,
  r.conflicts.length ? `These have conflicts that must be resolved first: ${r.conflicts.slice(0, 20).join(", ")}${r.conflicts.length > 20 ? " and more" : ""}.` : "",
  r.stash ? `What was changed here before is in the git stash "${r.stash}": leave it alone unless asked.` : "",
  "Secret files such as .env and ignored files (dependencies, build output) did not come along.",
].filter(Boolean).join(" ");
