import { gunzipSync, gzipSync } from "node:zlib";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { CarryResult } from "../shared/carry.ts";
import type { WorkspaceJob } from "../shared/channelflow.ts";
import { FLOW } from "../shared/channelflow.ts";
import * as chat from "./agentchat.ts";
import * as lock from "./agentlock.ts";
import * as carry from "./carry.ts";
import type { Pull } from "./cardpr.ts";
import * as review from "./cardreview.ts";
import * as trees from "./cardtrees.ts";
import { isRepoRoot, runGit } from "./git.ts";
import { getAgentUsage } from "./agentusage.ts";
import { CHECK_INTERVAL, LIMIT_TRIES, againAt, limitWait, nextCheck } from "./chatlimits.ts";
import { clockAt } from "../shared/channelflow.ts";
import type { Logger } from "./log.ts";
import { writeAtomic } from "./atomicfile.ts";
import { loadConfig } from "./config.ts";
import { configDir } from "./paths.ts";
import { agentPolicy, ownerPolicy } from "./policy.ts";
import { get } from "./workspaces.ts";
import { ask, openChannel } from "./bridge/capabilities/peerutil.ts";

export type JobStatus = {
  state: "waiting" | "running" | "done" | "stopped" | "error";
  thread?: string; note?: string; base?: string; head?: string; bytes?: number; files?: string[]; /** Made in the card's own copy, on this branch. */ own?: true; branch?: string; /** Waiting for its plan's usage, until then. */ until?: number;
};
/** The worker ran out of usage: what it takes to go on. */
type Paused = { job: Extract<WorkspaceJob, { do: "start" }>; at: number; check?: true; ended: number; tries: number; base?: { head: string; tree: string }; tree?: string };
type Stored = JobStatus & { key?: string; commit?: string; landed?: true; pr?: Pull; left?: trees.Merged["left"]; patch?: string; ws?: string; tree?: string; baseTree?: string; cleanBase?: boolean; paused?: Paused };
const started = new Map<string, Promise<JobStatus>>();
type Start = Extract<WorkspaceJob, { do: "start" }>;
const queued = new Map<string, { job: Start; logger: Logger; at: number; remote: boolean; note?: string }>();
let clock: ReturnType<typeof setInterval> | undefined;
let processing = false;

/** Work in the folder itself waits for its turn there, that of a card with a copy only for the same card. */
const line = (job: Start) => job.tree ? trees.lockOf(job.tree) : job.ws;
function tick() {
  if (processing) return;
  processing = true;
  void (async () => {
    const seen = new Set<string>();
    for (const [run, item] of queued) {
      if (Date.now() - item.at > 30 * 60_000) {
        queued.delete(run);
        save(run, { state: "error", note: "Workspace wait expired after 30 minutes." });
        continue;
      }
      if (seen.has(line(item.job))) continue;
      seen.add(line(item.job));
      try {
        if (item.remote && !agentPolicy().remoteMessages) throw new Error("The device stopped accepting remote agent work");
        const result = await dispatch(item.logger, item.job);
        if (result.state !== "waiting") queued.delete(run);
        else item.note = result.note;
      } catch (e) {
        queued.delete(run);
        if (!read(run)) save(run, { state: "error", note: (e as Error).message });
      }
    }
  })().catch(() => {}).finally(() => {
    processing = false;
    if (!queued.size && clock) { clearInterval(clock); clock = undefined; }
  });
}
const home = () => join(configDir(), "channel-work");
const file = (run: string) => join(home(), run + ".json");
function read(run: string): Stored | undefined {
  try { return JSON.parse(readFileSync(file(run), "utf8")) as Stored; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
}
function save(run: string, data: Stored) {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writeAtomic(file(run), JSON.stringify(data));
}
function status(run: string): JobStatus {
  const pending = queued.get(run);
  const { patch: _, key: _key, commit: _commit, landed: _landed, pr: _pr, left: _left, ws: _ws, tree: _tree, baseTree: _baseTree, cleanBase: _clean, paused, ...record } = read(run) ?? { state: "waiting" as const, note: pending?.note } as Stored;
  if (paused) return { ...record, until: paused.at };
  if (record.state === "running" && !started.has(run) && !record.thread) return { ...record, state: "error", note: "The device restarted before the worker opened." };
  if (record.state === "running" && record.thread && !chat.kit.threads.get(record.thread)?.running) {
    return { ...record, state: "error", note: "The worker ended without saving its result." };
  }
  return record;
}

async function start(logger: Logger, job: Extract<WorkspaceJob, { do: "start" }>): Promise<JobStatus> {
  const before = read(job.run), cont = before?.paused; // it goes on after its usage ran out
  if (before && !cont) return status(job.run);
  if (ownerPolicy().readOnly || !agentPolicy().enabled) throw new Error("Agent work is disabled on this device");
  const w = get(job.ws), owner = "channel:" + job.run;
  let copy: trees.Copy | undefined;
  try {
    lock.claim(owner, "channel work", job.tree ? trees.lockOf(job.tree) : w.id, "channel");
    if (job.tree && !(copy = await trees.prepare(w, job.tree, job.card ? `#${job.card.id} ${job.card.title}` : job.run))) lock.claim(owner, "channel work", w.id, "channel");
  } catch (e) {
    lock.release(owner);
    const why = (e as Error).message;
    if (job.tree && !copy && !/busy|too many agent runs/.test(why)) { save(job.run, { state: "error", note: "The card's own copy of the project could not be made: " + why }); return status(job.run); }
    return { state: "waiting", note: why };
  }
  const root = copy?.path ?? w.path;
  let launched = false;
  try {
    let base: Awaited<ReturnType<typeof carry.snapshot>> | undefined;
    let snapshotError = "";
    if (await isRepoRoot(root)) {
      try { base = await carry.snapshot(root); }
      catch (e) { snapshotError = (e as Error).message; }
    }
    const prior = job.previous && read(job.previous);
    const previous = copy ? { head: copy.head, tree: copy.tree } : prior && prior.ws === w.id && prior.base && prior.baseTree ? { head: prior.base, tree: prior.baseTree } : undefined;
    if (job.previous && !previous) throw new Error("Previous revision baseline is unavailable");
    // in the project's own folder: all since it first began, unless somebody else changed something there meanwhile
    const origin = previous ?? (cont?.base && base && cont.tree === base.tree ? cont.base : base);
    const cleanBase = !!origin && (await runGit(root, ["rev-parse", origin.head + "^{tree}"])).trim() === origin.tree;
    save(job.run, { state: "running" });
    const task = (job.by ? workerNote(job.by.name) + (copy ? copyNote(w.path, copy) : "") : "") + job.text, on = cont && before.thread && chat.kit.threads.has(before.thread) ? before.thread : undefined;
    const result = chat.send(logger, {
      ...job.coding, ws: w.id, ...(job.images?.length ? { images: job.images } : {}), ...(on ? { thread: on, interrupted: task } : {}),
      prompt: on ? "Your plan's usage ran out, and it is available again now. Go on where you stopped: see first what is already done, and do not do it twice. Finish the whole task, and end with your report on all of it." : (cont ? "[A worker before you ran out of usage in the middle of this. What it did is still here: look at it first, and go on from there.]\n\n" : "") + task, via: "agent", ...(job.by ? { by: job.by.name } : {}),
      workspaceJob: { id: owner, ...(copy ? { tree: copy.path, lock: trees.lockOf(job.tree!) } : {}), finish: async (thread, turn) => {
        const said = (l: typeof turn.blocks) => l.filter((b) => b.k === "text" || b.k === "error").map((b) => b.text).join("\n").trim();
        const note = (said(turn.blocks.slice(turn.blocks.findLastIndex((b) => b.k === "tool") + 1)) || said(turn.blocks)).slice(-4000); // its final words are the report
        const end: Stored = { state: turn.state === "done" ? "done" : turn.state === "stopped" ? "stopped" : "error", thread: thread.id, note: snapshotError ? note + "\nNo Git baseline: " + snapshotError : note };
        if (base && origin) {
          try {
            const now = await carry.snapshot(root);
            const commit = copy && await trees.left(w.id, job.tree!, now.tree);
            const patch = await carry.patchOf(root, origin.tree, now.tree);
            if (patch.length > FLOW.patch) throw new Error("The patch is larger than " + FLOW.patch / 1024 + " KiB");
            const names = (await runGit(root, ["diff", "--name-only", "-z", "--no-renames", origin.tree, now.tree])).split("\0").filter(Boolean);
            Object.assign(end, { base: origin.head, baseTree: origin.tree, head: now.head, ws: w.id, tree: now.tree, cleanBase, bytes: patch.length, files: names.slice(0, 500), patch: gzipSync(patch).toString("base64"), ...(copy ? { own: true, branch: copy.branch, key: job.tree, commit } : {}) });
            if (copy && prior && prior.key === job.tree && prior.tree === now.tree && prior.baseTree === origin.tree) end.bytes = 0; // nothing new since the last revision
          } catch (e) { end.note += "\nCould not capture the patch: " + (e as Error).message; }
        }
        const wait = turn.state === "error" && (cont?.tries ?? 0) < LIMIT_TRIES ? limitWait({ ...turn, via: undefined }) : undefined;
        if (wait) {
          const at = againAt(wait, cont?.tries ?? 0, Date.now());
          save(job.run, { state: "waiting", thread: thread.id, note: `Its plan's usage ran out. It goes on by itself at ${clockAt(at)}.`, paused: { job, at, ended: turn.endedAt, tries: (cont?.tries ?? 0) + 1, ...(wait.kind === "check" ? { check: true as const } : {}), ...(!copy && origin && end.tree ? { base: { head: origin.head, tree: origin.tree }, tree: end.tree } : {}) } });
          logger.info(`worker ${job.run} is out of usage and goes on at ${new Date(at).toISOString()}`);
          return;
        }
        save(job.run, end);
      } },
    });
    launched = true;
    if (job.by && job.card) chat.markWorker(result.id, job.by, job.card);
    save(job.run, { state: "running", thread: result.id, ...(copy ? { own: true, branch: copy.branch } : {}) });
    return status(job.run);
  } catch (e) {
    if (!launched) save(job.run, { state: "error", note: (e as Error).message });
    throw e;
  } finally { if (!launched) lock.release(owner); }
}
const waking = new Set<string>();
/** A worker that ran out of usage goes on once its time has come. Whoever has the card asks for its state every few seconds, so this survives a restart without a clock of its own. */
function wake(logger: Logger, run: string, remote: boolean) {
  const paused = read(run)?.paused;
  if (!paused || paused.at > Date.now() || waking.has(run) || started.has(run) || ownerPolicy().readOnly || !agentPolicy().enabled || remote && !agentPolicy().remoteMessages) return;
  waking.add(run);
  void (async () => {
    if (paused.check && paused.job.coding?.agent) { // no time was given: see whether there is any usage again
      const [usage] = await getAgentUsage(paused.job.coding.agent, true).catch(() => []), next = usage?.windows.length ? nextCheck(usage.windows, { id: "", endedAt: paused.ended } as Parameters<typeof nextCheck>[1], Math.max(Date.now(), paused.ended + CHECK_INTERVAL)) : undefined;
      const now = read(run);
      if (now?.paused?.at !== paused.at) return; // stopped meanwhile
      if (next) { save(run, { ...now, note: `Its plan's usage ran out. It goes on by itself at ${clockAt(next.at)}.`, paused: { ...paused, at: next.at } }); return; }
    }
    await dispatch(logger, paused.job);
  })().catch((e: Error) => { logger.warn(`worker ${run} could not go on: ${e.message}`); if (read(run)?.paused) save(run, { state: "error", note: `Its plan's usage ran out, and it could not go on afterwards: ${e.message}` }); }).finally(() => waking.delete(run));
}
export type PatchChunk = { data: string; next: number | null; base: string };
export async function onWorkspace(logger: Logger, job: WorkspaceJob, remote = false): Promise<unknown> {
  if (job.do === "status") { wake(logger, job.run, remote); return status(job.run); }
  if (job.do === "patch") {
    const record = read(job.run);
    if (!record?.patch || !record.base) throw new Error("This run has no saved patch");
    const raw = gunzipSync(Buffer.from(record.patch, "base64"), { maxOutputLength: FLOW.patch });
    const end = Math.min(raw.length, job.offset + FLOW.chunk);
    if (job.offset > end) throw new Error("Patch offset is out of range");
    return { base: record.base, data: raw.subarray(job.offset, end).toString("base64"), next: end < raw.length ? end : null } satisfies PatchChunk;
  }
  if (remote && (!agentPolicy().remoteMessages || ownerPolicy().readOnly)) throw new Error("This device blocks remote agent work (agents.remoteMessages or read-only policy)");
  if (job.do === "stop") {
    queued.delete(job.run);
    const launching = started.get(job.run);
    if (launching) await launching.catch(() => {});
    const record = status(job.run);
    if (record.thread && record.state === "running") chat.stop(logger, record.thread);
    if (record.state === "waiting") save(job.run, { state: "stopped", note: "The workspace request was cancelled." });
    return status(job.run);
  }
  if (job.do === "tell") {
    const record = status(job.run);
    if (record.state !== "running" || !record.thread) throw new Error(record.state === "waiting" ? "The worker has not started. Stop it, and start it again with the new task." : "The worker is not running any more");
    chat.tell(record.thread, job.by, job.text);
    return { state: "running", note: "The worker reads it before its next step. If it ends first, its report says so." };
  }
  if (job.do === "land" || job.do === "pr" || job.do === "keep") {
    const record = read(job.run);
    if (!record?.ws || !record.key || !record.tree) throw new Error("This revision has no branch of its own");
    if (ownerPolicy().readOnly) throw new Error("This device is read-only");
    if (record.landed) return { files: 0, conflicts: [], ...(record.pr ? { pr: record.pr } : {}), ...(record.left ? { left: record.left } : {}) } satisfies trees.Merged;
    if ((job.do === "pr" || job.do === "keep" && job.push) && !ownerPolicy().gitNetwork) throw new Error("Network Git operations are switched off on the device of this workspace");
    const w = get(record.ws), rev = { commit: record.commit, tree: record.tree, name: job.name ?? "card" };
    const r = job.do === "pr" ? await trees.propose(w, record.key, { ...rev, title: job.title, text: job.text }) : job.do === "keep" ? await trees.leave(w, record.key, rev, job.push) : await trees.land(w, record.key, rev);
    if (!r.conflicts.length) save(job.run, { ...record, landed: true, ...(r.pr ? { pr: r.pr } : {}), ...(r.left ? { left: r.left } : {}) });
    return r;
  }
  if (job.do === "pull" || job.do === "answer") {
    const record = read(job.run);
    if (!record?.ws || !record.key || !record.pr) throw new Error("This revision has no pull request");
    const w = get(record.ws);
    return job.do === "pull" ? review.news(logger, w, record.key, job.run, record.pr.number, job, job.ack) : review.answer(logger, w, record.key, record.pr.number, job);
  }
  if (job.do === "untree") {
    if (lock.active(trees.lockOf(job.run))) throw new Error("A worker is still in it");
    await trees.drop(get(job.ws), job.run);
    return { ok: true };
  }
  if (job.do === "drop" || job.do === "offer") {
    const record = read(job.run);
    if (!record?.ws || !record.head || !record.tree || !record.cleanBase) throw new Error("This revision can be transferred as a patch. Commit transfer needs a clean starting checkout.");
    const w = get(record.ws);
    if (job.do === "drop") return carry.drop(w.path, job.branch);
    if (!ownerPolicy().gitNetwork) throw new Error("Network Git operations are disabled on the source device");
    const look = await carry.look(w);
    const remote = look.remotes.find((r) => job.keys.includes(r.key));
    if (!remote) throw new Error("The two workspaces have no shared Git remote");
    return { ...await carry.pushSnapshot(w.path, remote.name, record.head, record.tree), key: remote.key };
  }
  if (job.do === "apply") {
    if (ownerPolicy().readOnly || remote && !agentPolicy().remoteFiles) throw new Error("This device blocks remote file changes (agents.remoteFiles or read-only policy)");
    if (job.branch) {
      const dest = get(job.ws), { remotes } = await carry.look(dest);
      if (!ownerPolicy().gitNetwork) throw new Error("Network Git operations are disabled on the target device");
      if (lock.active(job.ws)) throw new Error("This workspace is busy");
      const offer = await workspaceCall<{ branch: string; commit: string; key: string }>(logger, job.source, { do: "offer", run: job.run, keys: remotes.map((r) => r.key).slice(0, 50) });
      let result: CarryResult | undefined, left: string | undefined, failure: unknown;
      try {
        const remote = remotes.find((r) => r.key === offer.key);
        if (!remote) throw new Error("The shared remote changed");
        result = await carry.apply(dest, { remote: remote.name, temp: offer.branch, commit: offer.commit, from: "channel revision" });
      } catch (e) { failure = e; }
      try { await workspaceCall(logger, job.source, { do: "drop", run: job.run, branch: offer.branch }); }
      catch { left = offer.branch; }
      if (!result) throw new Error((failure as Error)?.message + (left ? ". Temporary branch remains: " + left : ""));
      return { ...result, ...(left ? { left } : {}) };
    }
    const chunks: Buffer[] = [];
    let offset = 0, base = "";
    for (;;) {
      const part = await workspaceCall<PatchChunk>(logger, job.source, { do: "patch", run: job.run, offset });
      const piece = Buffer.from(part.data, "base64");
      if (piece.length > FLOW.chunk || offset + piece.length > FLOW.patch || (base && base !== part.base)) throw new Error("Invalid patch transfer");
      chunks.push(piece);
      base = part.base;
      if (part.next === null) break;
      if (!piece.length || part.next !== offset + piece.length) throw new Error("Invalid patch offset");
      offset = part.next;
    }
    const dest = get(job.ws);
    return carry.apply(dest, { patch: Buffer.concat(chunks), base, from: "channel revision" });
  }
  if (job.do !== "start") throw new Error("Unknown workspace job");
  if (queued.has(job.run)) return status(job.run);
  if (read(job.run)) return status(job.run);
  if (queued.size >= 100) throw new Error("This device's workspace queue is full");
  const wait = { job, logger, remote, at: Date.now(), note: "Waiting for the workspace" };
  if ([...queued.values()].some((x) => line(x.job) === line(job))) {
    queued.set(job.run, wait);
    clock ??= setInterval(tick, 2000); clock.unref?.();
    return status(job.run);
  }
  const result = await dispatch(logger, job);
  if (result.state === "waiting" && !read(job.run)) {
    queued.set(job.run, { ...wait, note: result.note ?? wait.note });
    clock ??= setInterval(tick, 2000); clock.unref?.();
  }
  return result;
}

async function dispatch(logger: Logger, job: Start): Promise<JobStatus> {
  const pending = started.get(job.run);
  if (pending) return pending;
  const task = start(logger, job);
  started.set(job.run, task);
  try { return await task; } finally { started.delete(job.run); }
}

/** What a worker for a card has to know about itself. It once waited for a thread and an answer that could never come. */
export const workerNote = (by: string) => `[You are the worker of ${by}, an agent in a channel. Nobody reads along here: you cannot post in the channel or its threads, so open none and ask nothing. Do not wait for a review, an approval or an answer: they come after you, on the card. Your work is over with this reply, so finish it completely and leave nothing for later. Your last message is your report, and ${by} brings it to the others. If the task wants a plan or a discussion first, read what you need, change nothing, and end with the complete plan and any open questions. Otherwise do the work, and decide small things yourself. You test it too, nobody does that after you: run the checks and tests it touches, try what you changed the way it is used, and fix what breaks. For something visible, look at it (a screenshot, sent with media.send). Your report says what changed, exactly what you ran and what came out, and what you could not test. Never say it works when you have not seen it work.]\n\n`;
/** The worker's own copy of the project. */
const copyNote = (path: string, { branch, clash, dirty }: trees.Copy) => `[You work in your own copy of the project, made for this card: the folder you are in, on the branch ${branch}. All you change there becomes the card's revision, and nothing else does; it goes into the project when the card is done.${dirty ? ` It starts from the last commit: ${dirty} ${dirty === 1 ? "file" : "files"} in the project's own folder ${dirty === 1 ? "has" : "have"} changes nobody committed, which you do not have. If the task needs them, say so in your report.` : ""} So never change the project's own folder (${path}); read there what the copy lacks, as it has no ignored files: install the packages first if you need them. Do not commit (that happens when you end), and do not switch, make or merge branches or worktrees.${clash ? ` The project has changed since the last revision, and the two do not fit together. Both are in your copy, with conflict markers in: ${clash.slice(0, 30).join(", ")}. Resolve them first, so that both changes still do what they were meant to, and test it.` : ""}]\n\n`;
export async function workspaceCall<T>(logger: Logger, dev: string, job: WorkspaceJob): Promise<T> {
  if (dev === loadConfig().deviceId) return await onWorkspace(logger, job) as T;
  return ask<T>(await openChannel({ id: dev }), { op: "query", q: "workspaceJob", job });
}
