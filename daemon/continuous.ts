import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ContinuousProposal, ContinuousTask, ContinuousTaskSummary, PatchRevision, ReferencePrompt } from "../shared/continuous.ts";
import { uploadedImage } from "./agentchat.ts";
import { parserFor } from "./agentparse.ts";
import { CONNECTORS, findBinary } from "./agents.ts";
import { getAgentUsage } from "./agentusage.ts";
import { ENV_KEEP, REPO_CONFIG } from "./agentrun.ts";
import { agentPolicy, DIFF_EXCLUDES, isInside, isSecretName, ownerPolicy } from "./policy.ts";
import * as git from "./git.ts";
import * as agentlock from "./agentlock.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import { notify } from "./watch.ts";
import * as ws from "./workspaces.ts";
import { promptContext } from "./workspacenotes.ts";
import { refName, relPath } from "../shared/rpc.ts";

const HEX = /^[0-9a-f]{16}$/;
const OUT_CAP = 2 * 1024 * 1024, PATCH_CAP = 1024 * 1024, TIMEOUT_MS = 15 * 60_000, MAX_TASKS = 30, MAX_REVISIONS = 20;
const CODE_EXT = new Set([".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx", ".cs", ".fs", ".fsx", ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".sc", ".swift", ".m", ".mm", ".py", ".pyi", ".pyx", ".rb", ".php", ".phtml", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".vue", ".svelte", ".astro", ".html", ".htm", ".css", ".scss", ".sass", ".less", ".sql", ".sh", ".bash", ".zsh", ".fish", ".ps1", ".psm1", ".bat", ".cmd", ".lua", ".pl", ".pm", ".r", ".R", ".jl", ".ex", ".exs", ".erl", ".hrl", ".hs", ".lhs", ".ml", ".mli", ".clj", ".cljs", ".cljc", ".dart", ".elm", ".sol", ".graphql", ".gql", ".proto", ".tf", ".hcl", ".nix", ".vim", ".el", ".groovy", ".gradle", ".make", ".mk"]);
const dir = () => join(configDir(), "continuous-tasks");
const workDir = () => join(configDir(), "agent-worktrees");
const secureDir = (path: string) => { mkdirSync(path, { recursive: true, mode: 0o700 }); try { chmodSync(path, 0o700); } catch {} };

type Live = { proc: Bun.Subprocess; cancel: "pause" | "stop" | null };
type StartReference = { id: string; title: string; text: string; files: string[]; images: { id: string; name: string }[] };
const tasks = new Map<string, ContinuousTask>();
const workers = new Set<string>();
const live = new Map<string, Live>();
const quotaTimers = new Map<string, ReturnType<typeof setTimeout>>();
const configUploads = new Map<string, { total: number; parts: Map<number, string>; bytes: number; at: number }>();
const readyConfigs = new Map<string, { json: string; at: number }>();
let loaded = false;

function load() {
  if (loaded) return;
  loaded = true;
  try {
    for (const file of readdirSync(dir())) {
      if (!/^[0-9a-f]{16}\.json$/.test(file)) continue;
      try {
        const task = JSON.parse(readFileSync(join(dir(), file), "utf8")) as ContinuousTask;
        if (!task || task.id !== file.slice(0, 16) || !Array.isArray(task.proposals) || !Array.isArray(task.references)) continue;
        if (!Number.isInteger(task.maxActiveItems) || task.maxActiveItems < 1 || task.maxActiveItems > 24) task.maxActiveItems = 5;
        tasks.set(task.id, task);
      } catch { /* Ignore a corrupt task without blocking the daemon. */ }
    }
  } catch { /* No task directory yet. */ }
}

function save(task: ContinuousTask) {
  secureDir(dir());
  const path = join(dir(), `${task.id}.json`), temp = path + ".tmp";
  writeFileSync(temp, JSON.stringify(task), { mode: 0o600 });
  try { chmodSync(temp, 0o600); } catch {}
  // Rename is atomic on the same volume, so a daemon shutdown cannot leave half a task record.
  renameSync(temp, path);
}

const stamp = (task: ContinuousTask) => { task.updatedAt = Date.now(); save(task); notify(task.ws, "continuous"); };
const owner = (id: string) => `continuous:${id}`;
const proposalOf = (task: ContinuousTask, id: string) => task.proposals.find((proposal) => proposal.id === id);

function summary(task: ContinuousTask): ContinuousTaskSummary {
  const { prompt, references, proposals, ...metadata } = task;
  return {
    ...metadata,
    promptPreview: prompt.split(/\r?\n/)[0]!.slice(0, 120),
    referencesCount: references.length,
    proposals: proposals.map((proposal) => {
      const revision = proposal.revisions.at(-1);
      const { revisions: _revisions, ...summary } = proposal;
      return { ...summary, revision: revision?.revision ?? 0, files: revision?.files ?? [], codeLines: revision?.codeLines ?? 0, withinLimit: revision?.withinLimit ?? true };
    }),
  };
}

export function list(wsId: string): ContinuousTaskSummary[] {
  load();
  ws.get(wsId);
  return [...tasks.values()].filter((task) => task.ws === wsId).sort((a, b) => b.updatedAt - a.updatedAt).map(summary);
}

export function patch(taskId: string, proposalId: string) {
  load();
  const task = tasks.get(taskId), proposal = task && proposalOf(task, proposalId);
  if (!task || !proposal) throw new Error("unknown patch");
  return { task: summary(task), proposal };
}

/** Temporary, chunked setup upload keeps rich prompts below the dashboard socket's per-request cap. */
export function upload(id: string, seq: number, total: number, data: string) {
  if (!HEX.test(id) || !Number.isInteger(seq) || !Number.isInteger(total) || total < 1 || total > 200 || seq < 0 || seq >= total || data.length > 12 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error("invalid continuous setup chunk");
  const now = Date.now();
  for (const [key, value] of configUploads) if (now - value.at > 5 * 60_000) configUploads.delete(key);
  for (const [key, value] of readyConfigs) if (now - value.at > 5 * 60_000) readyConfigs.delete(key);
  let pending = configUploads.get(id);
  if (!pending) {
    if (configUploads.size >= 4) throw new Error("too many continuous setup uploads in progress");
    pending = { total, parts: new Map(), bytes: 0, at: now }; configUploads.set(id, pending);
  }
  if (pending.total !== total) throw new Error("continuous setup chunk count changed");
  pending.at = now;
  const prior = pending.parts.get(seq);
  if (prior !== undefined && prior !== data) throw new Error("continuous setup chunk does not match its earlier copy");
  if (prior === undefined) { pending.parts.set(seq, data); pending.bytes += Buffer.from(data, "base64").length; }
  if (pending.bytes > 256 * 1024) { configUploads.delete(id); throw new Error("continuous setup is larger than 256 KiB"); }
  if (pending.parts.size !== total) return { done: false };
  const json = Array.from({ length: total }, (_, index) => pending!.parts.get(index) ?? "").join("");
  configUploads.delete(id);
  if (readyConfigs.size >= 4) {
    const oldest = [...readyConfigs.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) readyConfigs.delete(oldest[0]);
  }
  readyConfigs.set(id, { json: Buffer.from(json, "base64").toString("utf8"), at: now });
  return { done: true, id };
}

function config(id: string): { agent: string; prompt: string; references: StartReference[]; model?: string; effort?: string; baseBranch: string; maxIterations: number; maxActiveItems: number; maxCodeLines: number } {
  const upload = readyConfigs.get(id); readyConfigs.delete(id);
  if (!upload || Date.now() - upload.at > 5 * 60_000) throw new Error("continuous setup upload expired; submit it again");
  let raw: unknown;
  try { raw = JSON.parse(upload.json); } catch { throw new Error("invalid continuous setup data"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid continuous setup data");
  const value = raw as Record<string, unknown>;
  const agents = ["claude-code", "codex", "opencode", "antigravity"];
  if (typeof value.agent !== "string" || !agents.includes(value.agent)) throw new Error("unsupported agent");
  if (typeof value.prompt !== "string" || !value.prompt.trim() || value.prompt.length > 8000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value.prompt)) throw new Error("invalid development goal");
  const baseBranch = refName(value.baseBranch);
  if (!baseBranch) throw new Error("invalid base branch");
  const maxIterations = value.maxIterations === undefined ? 24 : value.maxIterations;
  const maxActiveItems = value.maxActiveItems === undefined ? 5 : value.maxActiveItems;
  const maxCodeLines = value.maxCodeLines === undefined ? 400 : value.maxCodeLines;
  if (typeof maxIterations !== "number" || !Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 24 || typeof maxActiveItems !== "number" || !Number.isInteger(maxActiveItems) || maxActiveItems < 1 || maxActiveItems > 24 || typeof maxCodeLines !== "number" || !Number.isInteger(maxCodeLines) || maxCodeLines < 1 || maxCodeLines > 100_000) throw new Error("invalid iteration, open patch or code line limit");
  if (value.model !== undefined && (typeof value.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/.test(value.model))) throw new Error("invalid model");
  if (value.effort !== undefined && (typeof value.effort !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(value.effort))) throw new Error("invalid effort");
  if (!Array.isArray(value.references) || value.references.length > 24) throw new Error("too many reference prompts");
  let imageCount = 0;
  const references: StartReference[] = value.references.map((rawReference) => {
    if (!rawReference || typeof rawReference !== "object" || Array.isArray(rawReference)) throw new Error("invalid reference prompt");
    const reference = rawReference as Record<string, unknown>;
    if (typeof reference.id !== "string" || !HEX.test(reference.id) || typeof reference.title !== "string" || !reference.title.trim() || reference.title.length > 100 || /[\x00-\x1f\x7f]/.test(reference.title)) throw new Error("invalid reference title");
    if (typeof reference.text !== "string" || reference.text.length > 8000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(reference.text)) throw new Error("invalid reference text");
    if (!Array.isArray(reference.files) || reference.files.length > 20) throw new Error("invalid reference file list");
    const files = reference.files.map((file) => relPath(file));
    if (files.some((file) => !file)) throw new Error("invalid reference file path");
    if (!Array.isArray(reference.images) || reference.images.length > 3) throw new Error("invalid reference image list");
    const images = reference.images.map((rawImage) => {
      if (!rawImage || typeof rawImage !== "object" || Array.isArray(rawImage)) throw new Error("invalid reference image");
      const image = rawImage as Record<string, unknown>;
      if (typeof image.id !== "string" || !HEX.test(image.id) || typeof image.name !== "string" || !image.name.trim() || image.name.length > 60 || /[\x00-\x1f\x7f]/.test(image.name) || ++imageCount > 6) throw new Error("invalid reference image");
      return { id: image.id, name: image.name.trim() };
    });
    if (!reference.text.trim() && !files.length && !images.length) throw new Error("a reference needs text, a workspace file or an image");
    return { id: reference.id, title: reference.title.trim(), text: reference.text.trim(), files: files as string[], images };
  });
  if (value.agent === "antigravity" && references.some((reference) => reference.images.length)) throw new Error("Antigravity CLI cannot take reference images; remove them or select another agent");
  return { agent: value.agent, prompt: value.prompt.trim(), references, baseBranch, maxIterations, maxActiveItems, maxCodeLines,
    ...(typeof value.model === "string" ? { model: value.model } : {}), ...(typeof value.effort === "string" ? { effort: value.effort } : {}) };
}

function safeWorktree(task: ContinuousTask, token: string) {
  const base = resolve(workDir()), target = resolve(base, task.ws, task.id, token);
  if (!HEX.test(task.id) || !/^[A-Za-z0-9_-]{1,32}$/.test(task.ws) || !/^[A-Za-z0-9_-]{1,100}$/.test(token) || target === base || !isInside(base, target)) throw new Error("invalid worktree path");
  secureDir(dirname(target));
  return target;
}

async function cleanupWorktree(root: string, path: string) {
  try { await git.runGit(root, ["worktree", "remove", "--force", path], { allowFail: true, timeout: 30_000 }); } catch {}
  try { rmSync(path, { recursive: true, force: true }); } catch {}
}

function diffPaths() { return ["--", ".", ...DIFF_EXCLUDES]; }

function codeLines(numstat: string) {
  let total = 0;
  for (const row of numstat.split("\0")) {
    if (!row) continue;
    const first = row.indexOf("\t"), second = row.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const added = row.slice(0, first), removed = row.slice(first + 1, second), path = row.slice(second + 1);
    if (!CODE_EXT.has((path.match(/\.[^./]+$/)?.[0] ?? "").toLowerCase())) continue; // configs, docs and assets do not consume the code line budget
    if (added === "-" || removed === "-") return { total: Number.POSITIVE_INFINITY, binaryCode: true };
    const a = Number(added), d = Number(removed);
    if (Number.isFinite(a) && Number.isFinite(d)) total += a + d;
  }
  return { total, binaryCode: false };
}

async function capture(path: string, baseCommit: string, maxCodeLines: number): Promise<PatchRevision> {
  await git.runGit(path, ["add", "-N", "--", "."], { allowFail: true, timeout: 30_000 });
  const nameResult = await git.exec(path, ["diff", "--name-only", "--no-renames", "-z", baseCommit, ...diffPaths()], {});
  if (nameResult.truncated) throw new Error("the candidate changed too many files to review");
  const files = [...new Set(nameResult.text.split("\0").filter(Boolean))];
  if (files.length > 500) throw new Error("the candidate changed more than 500 files");
  for (const file of files) {
    if (file.split(/[\\/]/).some((part) => part.toLowerCase() === ".git" || isSecretName(part))) throw new Error("the candidate touched a protected or secret file; its contents were discarded");
  }
  const diffResult = await git.exec(path, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--binary", "--no-renames", baseCommit, ...diffPaths()], {});
  if (diffResult.truncated || diffResult.buf.length > PATCH_CAP) throw new Error("candidate patch exceeds the 1 MiB review storage limit");
  const numstat = await git.runGit(path, ["diff", "--numstat", "--no-renames", "-z", baseCommit, ...diffPaths()], { timeout: 30_000 });
  const size = codeLines(numstat);
  if (size.binaryCode) throw new Error("binary source files are not supported in review patches");
  return { revision: 1, createdAt: Date.now(), diff: diffResult.text, files, codeLines: size.total, withinLimit: size.total <= maxCodeLines, summary: files.length ? `${files.length} changed file${files.length === 1 ? "" : "s"}; ${size.total} changed code lines.` : "No file changes were proposed." };
}

function envFor(agent: string, worktree: string) {
  const env: Record<string, string> = {};
  for (const key of ENV_KEEP) { const value = process.env[key]; if (value !== undefined) env[key] = value; }
  env.HOME ??= homedir();
  if (agent === "opencode") env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    permission: {
      read: { "*": "allow", "**/.env": "deny", "**/.env.*": "deny", "**/*.pem": "deny", "**/*.key": "deny", "**/*.p12": "deny", "**/*.pfx": "deny", "**/.npmrc": "deny" },
      edit: { "*": "allow", "**/.env": "deny", "**/.env.*": "deny", "**/*.pem": "deny", "**/*.key": "deny", "**/*.p12": "deny", "**/*.pfx": "deny", "**/.npmrc": "deny" },
      bash: "allow", task: "deny", external_directory: "deny", webfetch: "deny", websearch: "deny", skill: "deny", question: "deny",
    },
    tools: { bash: true, task: false, webfetch: false, websearch: false },
    instructions: [`Work only in ${worktree}. Do not access external directories.`],
  });
  return env;
}

function argsFor(agent: string, options: { model?: string; effort?: string; worktree: string; images: { path: string }[] }) {
  const model = options.model ? (agent === "opencode" && options.effort ? `${options.model}#${options.effort}` : options.model) : "";
  const imageArgs = (flag: string) => options.images.flatMap((image) => [flag, image.path]);
  if (agent === "claude-code") return ["-p", ...(model ? ["--model", model] : []), ...(options.effort ? ["--effort", options.effort] : []), "--permission-mode", "acceptEdits", "--output-format", "stream-json", "--verbose", "--max-turns", "35", ...(options.images.length ? ["--input-format", "stream-json"] : []), "--append-system-prompt", "Work only in the provided isolated worktree. Do not access the original workspace, change git branches, commit or push. Do not read or change secrets. Keep code changes within the supplied line budget.", "--disallowedTools", "Bash", "WebFetch", "WebSearch", "Task", "mcp__*", "Read(./.env)", "Read(./.env.*)", "Read(./**/.env)", "Read(./**/.env.*)", "Read(./**/*.pem)", "Read(./**/*.key)", "Read(./**/*.p12)", "Read(./**/*.pfx)", "Read(./**/.npmrc)", "Edit(./.env)", "Edit(./.env.*)", "Edit(./**/.env)", "Edit(./**/.env.*)", "Edit(./**/*.pem)", "Edit(./**/*.key)", "Edit(./**/*.p12)", "Edit(./**/*.pfx)", "Edit(./**/.npmrc)", "Write(./.env)", "Write(./.env.*)", "Write(./**/.env)", "Write(./**/.env.*)", "Write(./**/*.pem)", "Write(./**/*.key)", "Write(./**/*.p12)", "Write(./**/*.pfx)", "Write(./**/.npmrc)"];
  if (agent === "codex") return ["exec", "--json", ...(options.effort ? ["-c", `model_reasoning_effort=${options.effort}`] : []), ...(model ? ["--model", model] : []), ...imageArgs("--image"), "--sandbox", "workspace-write", "--ask-for-approval", "never", "--skip-git-repo-check", "--color", "never", "--ephemeral", "-"];
  if (agent === "opencode") return ["run", "--agent", "build", "--format", "json", ...imageArgs("--file"), ...(model ? ["--model", model] : [])];
  if (agent === "antigravity") {
    const settings = JSON.stringify({ agentMode: "accept-edits", toolPermission: "proceed-in-sandbox", enableTerminalSandbox: true, allowNonWorkspaceAccess: false,
      permissions: { deny: ["read_file(**/.env*)", "read_file(**/*.pem)", "read_file(**/*.key)", "read_file(**/.npmrc)", "write_file(**/.env*)", "write_file(**/*.pem)", "write_file(**/*.key)", "write_file(**/.npmrc)", "unsandboxed(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"] } });
    return ["--input-format", "stream-json", "--output-format", "stream-json", "--mode", "accept-edits", "--sandbox", "--settings", settings, ...(model ? ["--model", model] : []), ...(options.effort ? ["--effort", options.effort] : [])];
  }
  throw new Error("unknown agent");
}

function appendTail(current: string, text: string) { const clean = text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ""); return (current + clean).slice(-16_000); }

async function runAgent(task: ContinuousTask, worktree: string, prompt: string, images: ReferencePrompt["images"]): Promise<{ exit: number; output: string; response: string; cancelled: boolean }> {
  const connector = CONNECTORS.find((item) => item.id === task.agent), bin = connector && findBinary(connector);
  if (!bin) throw new Error("agent CLI not found");
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) throw new Error("agent is a .cmd/.bat shim; refusing to run it without a shell-safe launcher");
  const args = argsFor(task.agent, { model: task.model, effort: task.effort, worktree, images });
  const proc = Bun.spawn([bin, ...args], { cwd: worktree, env: envFor(task.agent, worktree), stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const active: Live = { proc, cancel: null };
  live.set(task.id, active);
  const body = task.agent === "antigravity" && images.length ? `${prompt}\n\nReference images are available in this worktree: ${images.map((image) => image.path).join(", ")}` : prompt;
  const input = task.agent === "antigravity" ? JSON.stringify({ event: "user", message: { content: body } }) + "\n"
    : task.agent === "claude-code" && images.length ? JSON.stringify({ type: "user", message: { role: "user", content: [
      { type: "text", text: prompt }, ...images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mime, data: readFileSync(image.path).toString("base64") } })),
    ] } }) + "\n" : prompt;
  try { proc.stdin.write(input); proc.stdin.end(); } catch { try { proc.kill(); } catch {} }
  let output = "", response = "", lineBuffer = "", outBytes = 0, overflow = false;
  const parser = parserFor(task.agent);
  const parseLine = (line: string) => {
    for (const event of parser?.(line) ?? []) if (event.t === "text") response = (response + event.delta).slice(-8000);
  };
  const pump = async (stream: ReadableStream<Uint8Array>, parseEvents: boolean) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      outBytes += chunk.byteLength;
      const text = decoder.decode(chunk, { stream: true });
      output = appendTail(output, text);
      if (parseEvents && parser) {
        lineBuffer += text;
        let newline = lineBuffer.indexOf("\n");
        while (newline >= 0) { parseLine(lineBuffer.slice(0, newline)); lineBuffer = lineBuffer.slice(newline + 1); newline = lineBuffer.indexOf("\n"); }
        if (lineBuffer.length > 1_000_000) lineBuffer = "";
      }
      if (outBytes > OUT_CAP && !overflow) { overflow = true; try { proc.kill(); } catch {} }
    }
    const final = decoder.decode();
    if (final) { output = appendTail(output, final); if (parseEvents && parser) lineBuffer += final; }
    if (parseEvents && parser && lineBuffer.trim()) parseLine(lineBuffer);
  };
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, TIMEOUT_MS);
  try {
    await Promise.all([pump(proc.stdout as ReadableStream<Uint8Array>, true), pump(proc.stderr as ReadableStream<Uint8Array>, false), proc.exited]);
  } finally { clearTimeout(timer); live.delete(task.id); }
  if (overflow) output = `${output}\nagent output exceeded the 2 MiB limit`;
  if (timedOut) output = `${output}\nagent timed out after 15 minutes`;
  return { exit: proc.exitCode ?? -1, output, response, cancelled: active.cancel !== null || task.state === "paused" || task.state === "stopped" };
}

function context(task: ContinuousTask, proposal: ContinuousProposal, ref: ReferencePrompt | undefined, rework: boolean, imagePaths: string[]) {
  const selected = ref ? `\nSelected reference: ${ref.title}\n${ref.text}${ref.files.length ? `\nReferenced workspace files: ${ref.files.join(", ")}` : ""}${imagePaths.length ? `\nReference images in the worktree: ${imagePaths.join(", ")}` : ""}\n` : "";
  const size = `Strict code size ceiling: no more than ${task.maxCodeLines} changed lines total (additions plus deletions) across source-code files. Configuration, documentation and other non-code files do not count. If a code change would exceed the ceiling, reduce it before finishing.`;
  const shared = promptContext(task.ws);
  if (rework) return `Rework this candidate in the current isolated worktree. It already contains the current patch on base ${proposal.baseCommit}. Apply the user feedback while preserving the original goal. Do not create branches, commits or push.\n\nOriginal development goal:\n${task.prompt}${selected}${shared}\nUser feedback:\n${proposal.comment ?? "Revise this candidate."}\n\n${size}`;
  return `You are performing continuous development iteration ${proposal.iteration} of ${task.maxIterations} for this repository. Work only in the isolated worktree. Explore the codebase, identify one useful, concrete improvement aligned with the user's goal and the selected reference, implement it, and explain what changed. Do not create branches, commit or push. Do not access secrets or files outside this worktree.\n\nDevelopment goal:\n${task.prompt}${selected}${shared}\n\n${size}\nKeep the patch focused. If there is no worthwhile change, leave the worktree unchanged and say why.`;
}

function quotaFailure(output: string) { return /(?:\b429\b|rate.?limit|quota.{0,30}(?:exhausted|exceeded|reached)|(?:exhausted|exceeded).{0,30}quota|too many requests|insufficient_quota|resource_exhausted|usage limit.{0,50}reset|hit.{0,20}limit)/i.test(output); }

async function quotaCheckAt(task: ContinuousTask) {
  try {
    const usage = await getAgentUsage(), entry = usage.find((item) => item.id === task.agent);
    const full = entry?.windows.filter((window) => window.usedPercent >= 99) ?? [];
    const resets = full.flatMap((window) => window.resetsAt && window.resetsAt > Date.now() ? [window.resetsAt] : []);
    return resets.length ? Math.min(...resets) + 30_000 : Date.now() + 5 * 60_000;
  } catch { return Date.now() + 5 * 60_000; }
}

function scheduleQuota(logger: Logger, task: ContinuousTask, checkAt: number) {
  clearTimeout(quotaTimers.get(task.id));
  task.state = "waiting-quota"; task.nextCheckAt = checkAt; stamp(task);
  const delay = Math.min(Math.max(1_000, checkAt - Date.now()), 24 * 60 * 60_000);
  quotaTimers.set(task.id, setTimeout(async () => {
    quotaTimers.delete(task.id);
    if (task.state !== "waiting-quota") return;
    try {
      const usage = await getAgentUsage(), entry = usage.find((item) => item.id === task.agent);
      if (task.state !== "waiting-quota") return;
      const exhausted = entry?.kind === "error" || (entry?.windows.some((window) => window.usedPercent >= 99) ?? false);
      if (exhausted) { scheduleQuota(logger, task, await quotaCheckAt(task)); return; }
      task.state = "running"; task.nextCheckAt = undefined; task.lastError = undefined; stamp(task);
      launch(logger, task);
    } catch { scheduleQuota(logger, task, Date.now() + 5 * 60_000); }
  }, delay));
}

function chooseReference(task: ContinuousTask) { return task.references.length ? task.references[Math.floor(Math.random() * task.references.length)] : undefined; }
const openProposals = (task: ContinuousTask) => task.proposals.filter((proposal) => ["working", "reworking", "pending", "over-limit", "error"].includes(proposal.state));

async function runOne(logger: Logger, task: ContinuousTask, proposal: ContinuousProposal, reworking: boolean) {
  const root = ws.get(task.ws).path;
  const worktree = safeWorktree(task, `${proposal.iteration}-${proposal.id}`);
  await cleanupWorktree(root, worktree);
  try {
    await git.runGit(root, ["worktree", "add", "--detach", worktree, proposal.baseCommit], { timeout: 90_000 });
    if (reworking && proposal.revisions.length) {
      const patchPath = join(dir(), `${task.id}-${proposal.id}-rework.patch`);
      writeFileSync(patchPath, proposal.revisions.at(-1)!.diff, { mode: 0o600 });
      try {
        await git.runGit(worktree, ["apply", "--binary", "--whitespace=nowarn", "--check", patchPath], { timeout: 30_000 });
        await git.runGit(worktree, ["apply", "--binary", "--whitespace=nowarn", patchPath], { timeout: 30_000 });
      } finally { rmSync(patchPath, { force: true }); }
    }
    if (task.state !== "running") return;
    const reference = task.references.find((item) => proposal.referenceId ? item.id === proposal.referenceId : item.title === proposal.reference);
    const imageDirName = `.doroko-reference-${proposal.id}`;
    const imageDir = join(worktree, imageDirName);
    const worktreeImages: ReferencePrompt["images"] = [];
    if (reference?.images.length) {
      mkdirSync(imageDir, { recursive: true });
      for (let i = 0; i < reference.images.length; i++) {
        const image = reference.images[i]!;
        const extension = image.mime === "image/jpeg" ? "jpg" : image.mime.slice("image/".length);
        const path = join(imageDir, `reference-${i + 1}.${extension}`);
        copyFileSync(image.path, path);
        worktreeImages.push({ ...image, path });
      }
    }
    const imagePaths = worktreeImages.map((image) => `${imageDirName}/${image.path.split(/[\\/]/).at(-1)}`);
    let result: Awaited<ReturnType<typeof runAgent>>;
    try { result = await runAgent(task, worktree, context(task, proposal, reference, reworking, imagePaths), worktreeImages); }
    finally { rmSync(imageDir, { recursive: true, force: true }); }
    if (result.cancelled || task.state === "paused" || task.state === "stopped") return;
    if (quotaFailure(result.output)) {
      if (reworking) proposal.state = "reworking";
      task.lastError = "The provider reported a quota or rate limit. Waiting for its usage window to reset.";
      scheduleQuota(logger, task, await quotaCheckAt(task));
      return;
    }
    if (result.exit !== 0) throw new Error(result.output.trim().slice(-500) || `agent exited with code ${result.exit}`);
    const revision = await capture(worktree, proposal.baseCommit, task.maxCodeLines);
    revision.revision = (proposal.revisions.at(-1)?.revision ?? 0) + 1;
    if (result.response.trim()) revision.summary = `${revision.summary} ${result.response.trim().slice(-400)}`;
    proposal.revisions.push(revision);
    proposal.state = revision.withinLimit ? "pending" : "over-limit";
    proposal.error = undefined; proposal.updatedAt = Date.now();
    task.lastError = undefined;
    stamp(task);
    logger.info(`continuous proposal ${proposal.id} ready (${revision.files.length} files, ${revision.codeLines} code lines)`);
  } finally { await cleanupWorktree(root, worktree); }
}

async function runTask(logger: Logger, task: ContinuousTask) {
  if (workers.has(task.id)) return;
  workers.add(task.id);
  try {
    while (task.state === "running") {
      if (!agentPolicy().enabled || ownerPolicy().readOnly) {
        task.state = "paused"; task.lastError = !agentPolicy().enabled ? "Agent sessions were disabled on this device." : "The device is in read-only mode."; stamp(task); break;
      }
      let proposal = task.proposals.find((item) => item.state === "reworking" || item.state === "working");
      const reworking = proposal?.state === "reworking";
      if (!proposal) {
        if (task.completedIterations >= task.maxIterations) { task.state = "completed"; task.nextCheckAt = undefined; stamp(task); break; }
        if (openProposals(task).length >= task.maxActiveItems) {
          task.state = "waiting-review"; task.lastError = undefined; stamp(task); break;
        }
        const root = ws.get(task.ws).path;
        const baseCommit = (await git.runGit(root, ["rev-parse", "--verify", `refs/heads/${task.baseBranch}^{commit}`])).trim();
        if (!/^[0-9a-f]{40,64}$/.test(baseCommit)) throw new Error("could not resolve the selected base branch");
        const reference = chooseReference(task), now = Date.now();
        proposal = { id: randomBytes(8).toString("hex"), iteration: ++task.completedIterations, reference: reference?.title, referenceId: reference?.id, baseCommit,
          title: reference?.title || task.prompt.split(/\r?\n/)[0]!.slice(0, 80) || `Iteration ${task.completedIterations}`,
          state: "working", revisions: [], createdAt: now, updatedAt: now };
        task.proposals.push(proposal); stamp(task);
      } else if (proposal.state === "working") {
        // A daemon restart interrupted this iteration; rerun it from its original base snapshot.
        proposal.updatedAt = Date.now(); stamp(task);
      }
      try { await runOne(logger, task, proposal, !!reworking); }
      catch (error) {
        if (task.state === "paused" || task.state === "stopped") break;
        const message = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
        proposal.state = "error"; proposal.error = message; proposal.updatedAt = Date.now();
        task.state = "error"; task.nextCheckAt = undefined; task.lastError = message; stamp(task);
      }
      if (task.state !== "running") break;
    }
  } catch (error) {
    if (task.state === "running") { task.state = "error"; task.lastError = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500); stamp(task); }
  } finally {
    workers.delete(task.id);
    if (["paused", "waiting-review", "stopped", "completed", "error"].includes(task.state)) agentlock.release(owner(task.id));
  }
}

function launch(logger: Logger, task: ContinuousTask) {
  if (workers.has(task.id)) return;
  try { agentlock.claim(owner(task.id), "continuous development", task.ws); }
  catch (error) { task.state = "paused"; task.lastError = (error as Error).message; stamp(task); return; }
  void runTask(logger, task);
}

export async function start(logger: Logger, wsId: string, uploadId: string) {
  load();
  if (!agentPolicy().enabled) throw new Error("agent sessions are disabled on this device (enable them there with: doroko agents on)");
  if (agentlock.active()) throw new Error(`agent is busy in ${agentlock.active()!.mode} mode`);
  const input = config(uploadId);
  const connector = CONNECTORS.find((item) => item.id === input.agent), bin = connector && findBinary(connector);
  if (!connector || !bin) throw new Error("agent not installed");
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) throw new Error("agent is a .cmd/.bat shim; refusing to run it without a shell-safe launcher");
  const root = ws.get(wsId).path;
  const now = Date.now(), id = randomBytes(8).toString("hex"), privateDir = join(dir(), id), lockOwner = owner(id);
  // Reserve the one device-wide agent slot before asynchronous Git checks can race another start.
  agentlock.claim(lockOwner, "continuous development", wsId);
  let task: ContinuousTask | undefined;
  try {
    await git.repo(root);
    if (!agentPolicy().trustRepoConfig) {
      const hit = REPO_CONFIG.find((name) => existsSync(join(root, name)));
      if (hit) throw new Error(`repo contains agent config (${hit}) that could execute code; to allow it, run on the device: doroko agents --trust-repo-config on`);
    }
    const branchCheck = await git.exec(root, ["show-ref", "--verify", "--quiet", `refs/heads/${input.baseBranch}`], { allowFail: true });
    if (branchCheck.code !== 0) throw new Error("selected base branch does not exist");
    if (tasks.size >= MAX_TASKS) {
      const old = [...tasks.values()].filter((item) => ["completed", "stopped", "error"].includes(item.state)).sort((a, b) => a.updatedAt - b.updatedAt)[0];
      if (old) { removeTaskFiles(old); tasks.delete(old.id); }
      else throw new Error(`at most ${MAX_TASKS} continuous runs can be kept on this device`);
    }
    for (const reference of input.references) for (const file of reference.files) {
      if (file.split("/").some(isSecretName)) throw new Error(`reference file is protected: ${file}`);
    }
    secureDir(privateDir);
    const storedReferences: ReferencePrompt[] = input.references.map((reference) => ({ ...reference, images: reference.images.map((image, index) => {
      const uploaded = uploadedImage(image.id);
      const path = join(privateDir, `${reference.id}-${index + 1}.${uploaded.ext}`);
      copyFileSync(uploaded.file, path); try { chmodSync(path, 0o600); } catch {}
      return { name: image.name, mime: uploaded.mime, path };
    }) }));
    task = { id, ws: wsId, agent: input.agent, prompt: input.prompt, references: storedReferences, baseBranch: input.baseBranch,
      maxIterations: input.maxIterations, maxActiveItems: input.maxActiveItems, maxCodeLines: input.maxCodeLines, completedIterations: 0, state: "running", proposals: [], createdAt: now, updatedAt: now,
      ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}) };
    tasks.set(task.id, task);
    stamp(task);
    launch(logger, task);
    return summary(task);
  } catch (error) {
    if (task) tasks.delete(task.id);
    rmSync(join(dir(), `${id}.json`), { force: true });
    rmSync(privateDir, { recursive: true, force: true });
    agentlock.release(lockOwner);
    throw error;
  }
}

export function pause(logger: Logger, id: string) {
  load(); const task = tasks.get(id);
  if (!task) throw new Error("unknown continuous run");
  if (task.state !== "running" && task.state !== "waiting-quota") throw new Error("this continuous run is not active");
  task.state = "paused"; task.nextCheckAt = undefined; clearTimeout(quotaTimers.get(id)); quotaTimers.delete(id);
  const process = live.get(id); if (process) { process.cancel = "pause"; try { process.proc.kill(); } catch {} }
  stamp(task); logger.info(`continuous run ${id} paused`);
  if (!workers.has(id)) agentlock.release(owner(id));
  return summary(task);
}

export function stop(logger: Logger, id: string) {
  load(); const task = tasks.get(id);
  if (!task) throw new Error("unknown continuous run");
  if (task.state === "stopped") return summary(task);
  task.state = "stopped"; task.nextCheckAt = undefined; clearTimeout(quotaTimers.get(id)); quotaTimers.delete(id);
  const process = live.get(id); if (process) { process.cancel = "stop"; try { process.proc.kill(); } catch {} }
  stamp(task); logger.info(`continuous run ${id} stopped`);
  if (!workers.has(id)) agentlock.release(owner(id));
  return summary(task);
}

export function resume(logger: Logger, id: string) {
  load(); const task = tasks.get(id);
  if (!task) throw new Error("unknown continuous run");
  if (task.state !== "paused" && task.state !== "error" && task.state !== "waiting-quota") throw new Error("this continuous run cannot be resumed");
  clearTimeout(quotaTimers.get(id)); quotaTimers.delete(id);
  task.state = "running"; task.nextCheckAt = undefined; task.lastError = undefined; stamp(task);
  launch(logger, task);
  return summary(task);
}

function resumeAfterReview(logger: Logger, task: ContinuousTask) {
  if (task.state !== "waiting-review" || openProposals(task).length >= task.maxActiveItems) return;
  task.state = "running"; task.lastError = undefined; stamp(task); launch(logger, task);
}

export function rework(logger: Logger, taskId: string, proposalId: string, comment: string) {
  load(); const task = tasks.get(taskId), proposal = task && proposalOf(task, proposalId);
  if (!task || !proposal) throw new Error("unknown patch");
  if (!["pending", "over-limit", "error"].includes(proposal.state)) throw new Error("this patch cannot be sent for rework");
  if (proposal.revisions.length >= MAX_REVISIONS) throw new Error(`this patch has reached ${MAX_REVISIONS} rework revisions`);
  if (task.state === "stopped") throw new Error("this continuous run was stopped; start a new run to continue");
  proposal.comment = comment; proposal.state = "reworking"; proposal.error = undefined; proposal.updatedAt = Date.now();
  const wasWaiting = task.state === "waiting-quota";
  if (!wasWaiting) { task.state = "running"; task.lastError = undefined; }
  stamp(task);
  if (!wasWaiting) launch(logger, task);
  return summary(task);
}

export function reject(logger: Logger, taskId: string, proposalId: string, comment?: string) {
  load(); const task = tasks.get(taskId), proposal = task && proposalOf(task, proposalId);
  if (!task || !proposal) throw new Error("unknown patch");
  if (!["pending", "over-limit", "error"].includes(proposal.state)) throw new Error("this patch cannot be rejected in its current state");
  proposal.state = "rejected"; proposal.comment = comment; proposal.updatedAt = Date.now(); stamp(task);
  resumeAfterReview(logger, task);
  return summary(task);
}

export function deleteRejectedProposal(logger: Logger, taskId: string, proposalId: string) {
  load(); const task = tasks.get(taskId), proposal = task && proposalOf(task, proposalId);
  if (!task || !proposal) throw new Error("unknown patch");
  if (proposal.state !== "rejected") throw new Error("only rejected patches can be deleted from review history");
  task.proposals = task.proposals.filter((item) => item.id !== proposalId);
  stamp(task); logger.info(`rejected continuous patch ${proposalId} deleted`);
  return summary(task);
}

export async function approve(logger: Logger, taskId: string, proposalId: string, branch: string) {
  load(); const task = tasks.get(taskId), proposal = task && proposalOf(task, proposalId), revision = proposal?.revisions.at(-1);
  if (!task || !proposal || !revision) throw new Error("unknown patch");
  if (proposal.state !== "pending" || !revision.withinLimit) throw new Error("only a current patch within the configured code size limit can be approved");
  const root = ws.get(task.ws).path;
  const exists = await git.exec(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true });
  if (exists.code === 0) throw new Error("a local branch with that name already exists");
  const worktree = safeWorktree(task, `approved-${proposal.id}`);
  const patchPath = join(dir(), `${task.id}-${proposal.id}-approve.patch`);
  let madeBranch = false;
  try {
    await cleanupWorktree(root, worktree);
    await git.runGit(root, ["worktree", "add", "-b", branch, worktree, proposal.baseCommit], { timeout: 90_000 });
    madeBranch = true;
    writeFileSync(patchPath, revision.diff, { mode: 0o600 });
    await git.runGit(worktree, ["apply", "--binary", "--whitespace=nowarn", "--check", patchPath], { timeout: 30_000 });
    await git.runGit(worktree, ["apply", "--binary", "--whitespace=nowarn", patchPath], { timeout: 30_000 });
    await git.runGit(worktree, ["add", "--all"]);
    const staged = await git.exec(worktree, ["diff", "--cached", "--quiet"], { allowFail: true });
    if (staged.code === 0) throw new Error("patch has no changes to commit");
    const message = proposal.title.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 100) || `Agent iteration ${proposal.iteration}`;
    await git.runGit(worktree, ["-c", "user.name=Doroko Agent", "-c", "user.email=agent@doroko.local", "commit", "--no-verify", "-m", message], { timeout: 60_000 });
    await git.runGit(root, ["worktree", "remove", "--force", worktree], { timeout: 30_000 });
    proposal.state = "approved"; proposal.branch = branch; proposal.updatedAt = Date.now(); stamp(task);
    logger.info(`continuous patch ${proposal.id} approved to local branch ${branch}`);
    resumeAfterReview(logger, task);
    return summary(task);
  } catch (error) {
    await cleanupWorktree(root, worktree);
    if (madeBranch) await git.runGit(root, ["branch", "-D", branch], { allowFail: true });
    throw error;
  } finally { rmSync(patchPath, { force: true }); }
}

export function removeTask(logger: Logger, id: string) {
  load(); const task = tasks.get(id);
  if (!task) throw new Error("unknown continuous run");
  if (["running", "waiting-quota"].includes(task.state)) throw new Error("pause or stop the continuous run before deleting it");
  if (workers.has(id)) throw new Error("the agent process is still stopping; try deleting this run again in a moment");
  removeTaskFiles(task); tasks.delete(id); logger.info(`continuous run ${id} deleted`); notify(task.ws, "continuous");
  return {};
}

function removeTaskFiles(task: ContinuousTask) {
  rmSync(join(dir(), `${task.id}.json`), { force: true });
  rmSync(join(dir(), task.id), { recursive: true, force: true });
  const root = (() => { try { return ws.get(task.ws).path; } catch { return ""; } })();
  if (root) for (const proposal of task.proposals) void cleanupWorktree(root, safeWorktree(task, `${proposal.iteration}-${proposal.id}`));
  // The approved worktree is always removed after the commit; branch refs remain in the user's repository.
}

/** Restore work interrupted by a daemon restart; one persisted task owns the device until paused or finished. */
export function recover(logger: Logger) {
  load();
  for (const task of [...tasks.values()].filter((item) => item.state === "running" || item.state === "waiting-quota" || item.state === "waiting-review").sort((a, b) => a.updatedAt - b.updatedAt)) {
    if (task.state === "waiting-review") {
      if (openProposals(task).length >= task.maxActiveItems) continue;
      task.state = "running"; stamp(task);
    }
    if (!agentPolicy().enabled) { task.state = "paused"; task.lastError = "Agent sessions are disabled on this device."; stamp(task); continue; }
    try {
      agentlock.claim(owner(task.id), "continuous development", task.ws);
      if (task.state === "waiting-quota") scheduleQuota(logger, task, task.nextCheckAt ?? Date.now());
      else launch(logger, task);
    } catch {
      task.state = "paused"; task.lastError = "Another agent session is active; resume this run when it finishes."; stamp(task);
    }
    break;
  }
}
