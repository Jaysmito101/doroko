import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PULL_URL } from "../shared/channelflow.ts";
import { findBinary } from "./agents.ts";
import { cloneUrl } from "./carry.ts";
import { exec, isRepoRoot, runGit, safeRemoteError } from "./git.ts";
import { ownerPolicy } from "./policy.ts";
import type { Workspace } from "./workspaces.ts";
import { existsSync } from "node:fs";

/**
 * Pull requests for finished cards, with the GitHub CLI and whoever is signed in there. Only its `api` command is used, outside the repository, so that
 * nothing in the repository can steer it; branches are pushed by git itself, with the CLI's sign-in, to the address the workspace has for GitHub.
 */
export type Hub = { slug: string; url: string };
/** Where a branch is pushed to. */
type Where = { url: string; name: string; /** What git needs for it. */ pre: string[] };
export type Can = { ok: boolean; /** What is in the way. */ why?: string; /** Where it goes: a remote, or "owner/repo". */ to?: string };
/** What can become of finished cards in a workspace. branch: they have one of their own at all. */
export type Ready = Record<"branch" | "push" | "pr", Can>;
type Out = { code: number; out: string; err: string };

const KEEP = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "USER", "USERNAME", "HOMEDRIVE", "HOMEPATH", "ProgramData", "ProgramFiles", "COMSPEC", "PATHEXT",
  "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR", "HTTPS_PROXY", "https_proxy"];
const env = () => ({ ...Object.fromEntries(KEEP.flatMap((k) => process.env[k] === undefined ? [] : [[k, process.env[k]!]])), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" });
/** What touches the outside. Tests put their own in. */
export const gh = {
  bin: () => findBinary({ id: "gh", name: "GitHub CLI", bins: ["gh"], configDirs: [], sessions: false, extraDirs: [join(process.env.ProgramFiles ?? "C:\\Program Files", "GitHub CLI"), join(homedir(), "scoop", "shims"), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"] }),
  async run(bin: string, args: string[], input?: string): Promise<Out> {
    const p = Bun.spawn([bin, ...args], { cwd: tmpdir(), env: env(), stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe", windowsHide: true });
    let late = false; const timer = setTimeout(() => { late = true; p.kill(); }, 30_000);
    try {
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      if (late) throw new Error("GitHub did not answer in time");
      return { code, out, err };
    } finally { clearTimeout(timer); }
  },
  /** How git reaches GitHub: with the sign-in of the CLI, and nobody else's. */
  git: (bin: string) => ["-c", "credential.helper=", "-c", `credential.https://github.com.helper=!'${bin.replaceAll("\\", "/").replaceAll("'", "'\\''")}' auth git-credential`],
  /** What git needs for any other remote: nothing. */ plain: [] as string[],
  url: (slug: string) => `https://github.com/${slug}.git`,
};
function cli() {
  const bin = gh.bin();
  if (!bin) throw new Error("the GitHub CLI (gh) is not installed on this device");
  return bin;
}
export async function api<T>(path: string, body?: object): Promise<T> {
  const r = await gh.run(cli(), ["api", "--hostname", "github.com", "-H", "Accept: application/vnd.github+json", ...(body ? ["--method", "POST", "--input", "-"] : []), path], body && JSON.stringify(body));
  if (r.code === 4 || r.code && /gh auth login|HTTP 401/.test(r.err)) throw new Error("the GitHub CLI is not signed in on this device (gh auth login)");
  let got: any; try { got = JSON.parse(r.out); } catch { /* said below */ }
  if (r.code) throw new Error("GitHub: " + ([got?.message, ...(Array.isArray(got?.errors) ? got.errors.map((e: any) => e?.message) : [])].filter((x) => typeof x === "string").join(". ") || r.err.trim() || "no answer").slice(0, 200));
  if (got === undefined) throw new Error("GitHub gave an answer that cannot be read");
  return got as T;
}

/** The GitHub repository of a workspace: where its branch is pushed to, else "origin", else the only one there is. */
export async function hubOf(root: string, branch?: string): Promise<Hub> {
  const names = (await runGit(root, ["remote"], { allowFail: true })).split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 20), hubs = new Map<string, string>();
  for (const name of names) {
    const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(cloneUrl((await runGit(root, ["remote", "get-url", name], { allowFail: true })).trim()) ?? "");
    if (m) hubs.set(name, m[1]!);
  }
  const own = branch && (await runGit(root, ["config", `branch.${branch}.remote`], { allowFail: true })).trim();
  const slug = own && hubs.get(own) || hubs.get("origin") || (new Set(hubs.values()).size === 1 ? [...hubs.values()][0] : undefined);
  if (!slug) throw new Error(hubs.size ? "it has several GitHub remotes, and none of them is origin" : "it has no GitHub remote");
  return { slug, url: gh.url(slug) };
}
/** The repository as GitHub has it. Throws when nothing can be pushed there. */
export async function reach(hub: Hub): Promise<{ main: string }> {
  const r = await api<{ default_branch?: unknown; archived?: unknown; permissions?: { push?: unknown } }>("repos/" + hub.slug);
  if (r.archived) throw new Error(`${hub.slug} is archived on GitHub`);
  if (!r.permissions?.push) throw new Error(`whoever is signed in to the GitHub CLI may not push to ${hub.slug}`);
  return { main: typeof r.default_branch === "string" ? r.default_branch : "main" };
}
/** The remote a branch of the workspace goes to: the one it has in Git, else "origin", else the only one. Reached as the person's own git does. */
export async function remoteOf(root: string, branch?: string): Promise<Where> {
  const names = (await runGit(root, ["remote"], { allowFail: true })).split("\n").map((x) => x.trim()).filter((x) => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(x));
  const own = branch && (await runGit(root, ["config", `branch.${branch}.remote`], { allowFail: true })).trim(), name = own && names.includes(own) ? own : names.includes("origin") ? "origin" : names.length === 1 ? names[0] : undefined;
  if (!name) throw new Error(names.length ? "it has several remotes, and none of them is origin" : "it has no remote");
  return { url: name, name, pre: gh.plain };
}
/** What can become of finished cards of this workspace. */
export async function ready(w: Workspace): Promise<Ready> {
  const can = async (f: () => Promise<string | void>): Promise<Can> => { try { const to = await f(); return { ok: true, ...(to ? { to } : {}) }; } catch (e) { return { ok: false, why: (e as Error).message.slice(0, 300) }; } };
  const net = () => { if (!ownerPolicy().gitNetwork) throw new Error("network Git operations are switched off on this device"); };
  const branch = await can(async () => {
    if (ownerPolicy().readOnly) throw new Error("this device is read-only");
    if (!(await isRepoRoot(w.path))) throw new Error("it is not a Git repository");
    if (existsSync(join(w.path, ".gitmodules"))) throw new Error("it has Git submodules, so cards get no branch of their own");
  });
  if (!branch.ok) return { branch, push: branch, pr: branch };
  const on = (await runGit(w.path, ["symbolic-ref", "-q", "--short", "HEAD"], { allowFail: true })).trim();
  const [push, pr] = await Promise.all([
    can(async () => { net(); return (await remoteOf(w.path, on)).name; }),
    can(async () => { net(); cli(); const hub = await hubOf(w.path, on); await reach(hub); return hub.slug; }),
  ]);
  return { branch, push, pr };
}

const NET = { network: true, timeout: 90_000, allowFail: true } as const;
/** The newest commit of a branch on GitHub. */
export async function fetchBase(root: string, hub: Hub, branch: string): Promise<string> {
  const mine = "refs/doroko/pr-base", r = await exec(root, [...gh.git(cli()), "fetch", "-q", "--no-tags", "--recurse-submodules=no", hub.url, `+refs/heads/${branch}:${mine}`], NET);
  if (r.code) throw new Error(/couldn't find remote ref/i.test(r.err) ? `${branch} is not on GitHub yet: push it first` : "Git could not read from GitHub: " + r.err.trim().slice(0, 160));
  return (await runGit(root, ["rev-parse", "--verify", mine + "^{commit}"])).trim();
}
export const onHub = (hub: Hub): Where => ({ url: hub.url, name: "GitHub", pre: gh.git(cli()) });
/** Exactly this commit, as that branch. Never forced: what somebody else pushed there stays. */
export async function push(root: string, to: Where, commit: string, branch: string) {
  const r = await exec(root, [...to.pre, "push", "-q", "--no-follow-tags", "--recurse-submodules=no", to.url, `${commit}:refs/heads/${branch}`], NET);
  if (r.code) throw new Error(/non-fast-forward|fetch first/.test(r.err) ? `the branch ${branch} on ${to.name} has commits that are not here` : `${to.name} did not take the branch: ` + safeRemoteError(r.err.trim()).slice(0, 160));
}
export type Pull = { number: number; url: string; /** It was open already, and now has the new commits. */ had?: true };
function pullOf(x: unknown, had?: true): Pull {
  const p = x as { number?: unknown; html_url?: unknown };
  if (typeof p?.number !== "number" || !Number.isInteger(p.number) || typeof p.html_url !== "string" || !PULL_URL.test(p.html_url)) throw new Error("GitHub gave an answer that cannot be read");
  return { number: p.number, url: p.html_url, ...(had ? { had } : {}) };
}
/** The open pull request of the branch, or a new one. */
export async function request(hub: Hub, a: { branch: string; into: string; title: string; text: string }): Promise<Pull> {
  const open = await api<unknown[]>(`repos/${hub.slug}/pulls?state=open&head=${encodeURIComponent(hub.slug.split("/")[0] + ":" + a.branch)}&base=${encodeURIComponent(a.into)}`);
  if (Array.isArray(open) && open.length) return pullOf(open[0], true);
  return pullOf(await api("repos/" + hub.slug + "/pulls", { title: a.title, head: a.branch, base: a.into, body: a.text }));
}

/** How everything begins that Doroko writes on GitHub. */
export const MARK = "> **Automated";
/** At the top of every pull request. */
export const AUTOMATED = MARK + " pull request.** Doroko wrote and opened this without human intervention.";
/** Without the names of the person's agents, outside of code: who did it is nobody's business on GitHub. */
export function unnamed(text: string, names: string[]): string {
  const any = names.map((n) => n.trim()).filter(Boolean).sort((a, b) => b.length - a.length).map((n) => n.split(/[\s-]+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s-]+"));
  if (!any.length) return text;
  const name = new RegExp(`@?(?<![\\p{L}\\p{N}_])(?:${any.join("|")})(?![\\p{L}\\p{N}_])`, "gu");
  return text.split(/(```[^]*?```|`[^`\n]*`)/).map((part, i) => i % 2 ? part : part.replace(name, "an agent")).join("");
}
/** What an agent wrote for its channel, as it may stand on GitHub: nobody is notified and no issue is linked or closed by it, and it has no folders of this device. */
export function forGitHub(text: string, root: string): string {
  let s = text;
  for (const [path, as] of [[root, "."], [homedir(), "~"]] as const) for (const p of new Set([path, path.replaceAll("\\", "/"), path.replaceAll("/", "\\")])) if (p.length > 3) s = s.replaceAll(p, as);
  s = s.split("\n").filter((l) => !/^\W*(co-authored-by:|generated (with|by) )/i.test(l)).join("\n");
  return s.split(/(```[^]*?```|`[^`\n]*`)/).map((part, i) => i % 2 ? part : part.replace(/@(?=[A-Za-z0-9])/g, "@\u200b").replace(/#(?=\d)/g, "#\u200b").replace(/\bGH-(?=\d)/gi, "GH\u200b-").replace(/(github\.com\/[\w.-]+\/[\w.-]+\/)(issues|pull)\//gi, "$1\u200b$2/")).join("").trim();
}
