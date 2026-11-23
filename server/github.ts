import { db } from "./db.ts";
import { open, seal } from "./secrets.ts";
import type { Session } from "./auth.ts";
import { err, json, readJson } from "./http.ts";
import { audit } from "./audit.ts";

const API = "https://api.github.com";
const API_VERSION = "2026-03-10";
const REPO_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_PART = /^[A-Za-z0-9_./-]{1,255}$/;

type Connection = { id: number; token_sealed: string; github_id: number; login: string };
type Repository = { owner: string; repo: string; connection_id: number };
type GitHubError = Error & { status: number };

function ghError(status: number, message: string): GitHubError {
  return Object.assign(new Error(message), { status });
}

function connection(uid: number, id: number): Connection | undefined {
  return db.query<Connection, [number, number]>("SELECT id, token_sealed, github_id, login FROM github_connections WHERE user_id = ? AND id = ?").get(uid, id) ?? undefined;
}

function connections(uid: number) {
  return db.query<{ id: number; login: string; updated_at: number }, [number]>(
    "SELECT id, login, updated_at FROM github_connections WHERE user_id = ? ORDER BY login COLLATE NOCASE",
  ).all(uid);
}

async function request<T>(token: string, path: string, method = "GET", body?: unknown): Promise<T> {
  return (await requestWithLink<T>(token, path, method, body)).data;
}

/** Last page number from GitHub's Link header (`<…&page=7>; rel="last"`), or 1 when there is only one page. */
export function lastPage(link: string | null): number {
  const m = link ? /[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(link) : null;
  return m ? Number(m[1]) : 1;
}

const MAX_LIST_PAGES = 30; // 3,000 items at 100 per page: plenty for branch pickers, bounded for rate limits

/** Every page of a GitHub list endpoint: reads the first page, then fetches the rest in parallel. `path` must not carry `page=`. */
async function requestAll<T>(token: string, path: string): Promise<{ items: T[]; capped: boolean }> {
  const sep = path.includes("?") ? "&" : "?";
  const first = await requestWithLink<T[]>(token, `${path}${sep}per_page=100&page=1`);
  const last = lastPage(first.link);
  const pages = Math.min(last, MAX_LIST_PAGES);
  const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => request<T[]>(token, `${path}${sep}per_page=100&page=${i + 2}`)));
  return { items: [first.data, ...rest].flat(), capped: last > MAX_LIST_PAGES };
}

async function requestWithLink<T>(token: string, path: string, method = "GET", body?: unknown): Promise<{ data: T; link: string | null }> {
  const response = await fetch(`${API}${path}`, {
    method,
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": API_VERSION,
      "user-agent": "Doroko-Dashboard",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => ({})) as Record<string, any>;
  if (!response.ok) {
    const message = typeof data.message === "string" ? data.message : "GitHub request failed";
    throw ghError(response.status, message.slice(0, 400));
  }
  return { data: data as T, link: response.headers.get("link") };
}

function failure(error: unknown): Response {
  if (error instanceof Error && "status" in error) {
    const status = (error as GitHubError).status;
    // 401 from GitHub must not become a dashboard-session 401 (the browser treats that as logout).
    if (status === 401) return err(422, "GitHub rejected this token. Reconnect with a valid token.");
    if (status === 403 && /rate limit/i.test(error.message)) return err(429, "GitHub API rate limit reached. Try again later.");
    if (status === 404) return err(404, "GitHub could not find that repository or pull request. Check the repository link and token access.");
    if (status === 422) return err(422, error.message);
    if (status === 403) return err(403, error.message);
    if (status >= 400 && status < 500) return err(status, error.message);
  }
  if (error instanceof Error && error.name === "TimeoutError") return err(504, "GitHub did not respond in time.");
  return err(502, error instanceof Error ? error.message.slice(0, 300) : "GitHub request failed");
}

function repoFor(uid: number, device: string, workspace: string): Repository | undefined {
  return db.query<Repository, [number, string, string]>(
    "SELECT owner, repo, connection_id FROM github_repositories WHERE user_id = ? AND device_id = ? AND workspace_id = ?",
  ).get(uid, device, workspace) ?? undefined;
}

function repoPath(repo: Repository, suffix: string) {
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}${suffix}`;
}

function validBranch(value: unknown): value is string {
  return typeof value === "string" && BRANCH_PART.test(value) && !value.startsWith("/") && !value.endsWith("/") && !value.includes("..") && !value.includes("//");
}

function labels(p: Record<string, any>) {
  return Array.isArray(p.labels) ? p.labels.slice(0, 10).map((l: any) => ({ name: String(l?.name ?? "").slice(0, 60), color: /^[0-9a-f]{6}$/i.test(l?.color) ? String(l.color) : "" })).filter((l: { name: string }) => l.name) : [];
}

function pullSummary(p: Record<string, any>) {
  return {
    number: Number(p.number), title: String(p.title ?? "Untitled pull request"), body: String(p.body ?? ""), state: String(p.state ?? "open"),
    draft: !!p.draft, htmlUrl: String(p.html_url ?? ""), createdAt: String(p.created_at ?? ""), updatedAt: String(p.updated_at ?? ""),
    mergedAt: p.merged_at ? String(p.merged_at) : null, author: String(p.user?.login ?? "unknown"),
    head: { ref: String(p.head?.ref ?? ""), sha: String(p.head?.sha ?? ""), repo: p.head?.repo?.full_name ? String(p.head.repo.full_name) : null },
    base: { ref: String(p.base?.ref ?? "") }, mergeable: typeof p.mergeable === "boolean" ? p.mergeable : null,
    mergeableState: String(p.mergeable_state ?? "unknown"), changedFiles: Number(p.changed_files ?? 0), additions: Number(p.additions ?? 0), deletions: Number(p.deletions ?? 0),
    commits: Number(p.commits ?? 0), comments: Number(p.comments ?? 0) + Number(p.review_comments ?? 0), labels: labels(p),
  };
}

/** A search hit is an issue object: no branch refs or diff stats, so those stay empty and the UI leaves them out. */
function searchSummary(p: Record<string, any>) {
  return {
    ...pullSummary({ ...p, head: undefined, base: undefined, merged_at: p.pull_request?.merged_at ?? null }),
    comments: Number(p.comments ?? 0),
  };
}

// Qualifiers a user may add to a search. Anything that could widen the search beyond the linked repository (repo:, org:,
// user:, is:issue …) is dropped; the server always pins `repo:` and `is:pr` itself.
const SEARCH_KEYS = new Set(["author", "assignee", "label", "head", "base", "review", "involves", "mentions", "commenter", "reviewed-by", "review-requested", "draft", "in", "no", "status"]);
const SEARCH_IS = new Set(["draft", "merged", "unmerged", "open", "closed"]);
export function searchTerms(raw: string): string {
  const text = raw.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 200);
  const tokens = text.match(/-?[A-Za-z-]+:"[^"]*"|"[^"]*"|\S+/g) ?? [];
  const kept: string[] = [];
  for (const token of tokens) {
    const q = /^-?([A-Za-z-]+):(.*)$/.exec(token);
    if (!q) { kept.push(token.replace(/:/g, " ")); continue; }
    const key = q[1]!.toLowerCase(), value = q[2]!;
    if (!/^(?:[A-Za-z0-9_.\/@*-]+|"[^"]*")$/.test(value)) continue;
    if (key === "is" ? SEARCH_IS.has(value.toLowerCase()) : SEARCH_KEYS.has(key)) kept.push(token);
  }
  return kept.join(" ").slice(0, 200).trim();
}

function commentEvent(kind: "conversation" | "review" | "inline", value: Record<string, any>) {
  return {
    id: String(value.id ?? ""), kind, author: String(value.user?.login ?? "unknown"), body: String(value.body ?? ""),
    createdAt: String(value.created_at ?? value.submitted_at ?? ""), updatedAt: value.updated_at ? String(value.updated_at) : null,
    state: value.state ? String(value.state) : null, path: value.path ? String(value.path) : null,
    line: typeof value.line === "number" ? value.line : typeof value.original_line === "number" ? value.original_line : null,
    side: value.side === "LEFT" ? "before" : value.side === "RIGHT" ? "after" : null,
    htmlUrl: String(value.html_url ?? ""),
  };
}

async function ensureDevice(uid: number, deviceId: string) {
  return db.query<{ id: string }, [string, number]>("SELECT id FROM devices WHERE id = ? AND owner_id = ?").get(deviceId, uid);
}

/** GitHub credentials and repository links are account-owned; all upstream URLs are built from validated owner/repo values. */
export async function handleGithub(req: Request, session: Session, path: string, ip: string): Promise<Response | null> {
  const method = req.method;
  if (path === "/api/github/connections") {
    if (method === "GET") {
      return json({ connections: connections(session.userId).map((item) => ({ id: item.id, login: item.login, updatedAt: item.updated_at })) });
    }
    if (method !== "POST") return null;
    const body = await readJson(req);
    const token = body?.token;
    if (typeof token !== "string" || token.length < 20 || token.length > 512 || /\s/.test(token)) return err(400, "Enter a valid GitHub token.");
    try {
      const user = await request<Record<string, any>>(token, "/user");
      if (typeof user.id !== "number" || typeof user.login !== "string") return err(502, "GitHub did not return an account identity.");
      db.query(`INSERT INTO github_connections (user_id, token_sealed, github_id, login, updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(user_id, github_id) DO UPDATE SET token_sealed=excluded.token_sealed, login=excluded.login, updated_at=excluded.updated_at`)
        .run(session.userId, seal(token), user.id, user.login, Date.now());
      const saved = db.query<{ id: number }, [number, number]>("SELECT id FROM github_connections WHERE user_id = ? AND github_id = ?").get(session.userId, user.id)!;
      audit(session.userId, "github_connected", `@${user.login}`, ip);
      return json({ connection: { id: saved.id, login: user.login } });
    } catch (error) { return failure(error); }
  }

  const removeConnection = /^\/api\/github\/connections\/(\d{1,10})$/.exec(path);
  if (removeConnection) {
    if (method !== "DELETE") return null;
    const item = connection(session.userId, Number(removeConnection[1]));
    db.query("DELETE FROM github_connections WHERE user_id = ? AND id = ?").run(session.userId, Number(removeConnection[1]));
    if (item) audit(session.userId, "github_disconnected", `@${item.login}`, ip);
    return json({ connections: connections(session.userId).map((item) => ({ id: item.id, login: item.login, updatedAt: item.updated_at })) });
  }

  const workspace = /^\/api\/github\/workspaces\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  const branchList = /^\/api\/github\/workspaces\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/branches$/.exec(path);
  const pulls = /^\/api\/github\/workspaces\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/pulls$/.exec(path);
  const pullDetail = /^\/api\/github\/workspaces\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/pulls\/(\d{1,10})$/.exec(path);
  const pullComment = /^\/api\/github\/workspaces\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/pulls\/(\d{1,10})\/(comments|reviews)$/.exec(path);
  const compare = /^\/api\/github\/workspaces\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/compare$/.exec(path);
  const template = /^\/api\/github\/workspaces\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/pull-template$/.exec(path);
  const route = workspace ?? branchList ?? pulls ?? pullDetail ?? pullComment ?? compare ?? template;
  if (!route) return null;
  const deviceId = route[1]!, workspaceId = route[2]!;
  if (!(await ensureDevice(session.userId, deviceId))) return err(404, "device not found");

  if (workspace) {
    if (method === "GET") {
      const linked = repoFor(session.userId, deviceId, workspaceId);
      return json({ repository: linked ? { owner: linked.owner, repo: linked.repo, connectionId: linked.connection_id } : null });
    }
    if (method === "DELETE") {
      const linked = repoFor(session.userId, deviceId, workspaceId);
      db.query("DELETE FROM github_repositories WHERE user_id = ? AND device_id = ? AND workspace_id = ?").run(session.userId, deviceId, workspaceId);
      if (linked) audit(session.userId, "github_repo_unlinked", `${deviceId}/${workspaceId} · ${linked.owner}/${linked.repo}`, ip);
      return json({ repository: null });
    }
    if (method !== "PUT") return null;
    const body = await readJson(req), owner = body?.owner, repo = body?.repo, connectionId = body?.connectionId;
    if (typeof owner !== "string" || typeof repo !== "string" || !REPO_PART.test(owner) || !REPO_PART.test(repo) || owner === "." || owner === ".." || repo === "." || repo === "..") return err(400, "Use a GitHub repository in owner/repo form.");
    if (typeof connectionId !== "number" || !Number.isSafeInteger(connectionId) || connectionId < 1) return err(400, "Choose a connected GitHub account.");
    const c = connection(session.userId, connectionId);
    if (!c) return err(409, "Connect that GitHub account first.");
    try {
      const ghRepo = await request<Record<string, any>>(open(c.token_sealed), `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
      if (!ghRepo?.owner?.login || !ghRepo?.name) return err(404, "GitHub did not return that repository.");
      db.query(`INSERT INTO github_repositories (user_id, device_id, workspace_id, connection_id, owner, repo, updated_at) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(user_id, device_id, workspace_id) DO UPDATE SET connection_id=excluded.connection_id, owner=excluded.owner, repo=excluded.repo, updated_at=excluded.updated_at`)
        .run(session.userId, deviceId, workspaceId, connectionId, ghRepo.owner.login, ghRepo.name, Date.now());
      audit(session.userId, "github_repo_linked", `${deviceId}/${workspaceId} → ${ghRepo.owner.login}/${ghRepo.name} (@${c.login})`, ip);
      return json({ repository: { owner: ghRepo.owner.login, repo: ghRepo.name, connectionId } });
    } catch (error) { return failure(error); }
  }

  const linked = repoFor(session.userId, deviceId, workspaceId);
  if (!linked) return err(409, "Link this workspace to a GitHub repository first.");
  const c = connection(session.userId, linked.connection_id);
  if (!c) return err(409, "Connect a GitHub token first.");
  const repository = linked;
  let token: string;
  try { token = open(c.token_sealed); } catch { return err(500, "The saved GitHub token could not be read. Reconnect it."); }

  try {
    if (branchList && method === "GET") {
      const [list, repo] = await Promise.all([
        requestAll<Record<string, any>>(token, repoPath(repository, "/branches")),
        request<Record<string, any>>(token, repoPath(repository, "")).catch(() => ({} as Record<string, any>)),
      ]);
      const defaultBranch = typeof repo.default_branch === "string" ? repo.default_branch : null;
      const branches = list.items.map((b) => ({ name: String(b.name ?? ""), protected: !!b.protected, sha: String(b.commit?.sha ?? "") }));
      // GitHub sorts by name; lead with the default branch, the usual merge target.
      branches.sort((a, b) => Number(b.name === defaultBranch) - Number(a.name === defaultBranch));
      return json({ branches, defaultBranch, capped: list.capped });
    }
    if (pulls && method === "GET") {
      const params = new URL(req.url).searchParams;
      const state = params.get("state") ?? "open";
      if (!(["open", "closed", "merged", "all"] as const).includes(state as "open")) return err(400, "Invalid pull request state.");
      const raw = (params.get("q") ?? "").trim();
      // "#123" / "123" jumps straight to that pull request: search does not match on numbers.
      const byNumber = /^#?(\d{1,10})$/.exec(raw);
      if (byNumber) {
        try { return json({ pulls: [pullSummary(await request<Record<string, any>>(token, repoPath(repository, `/pulls/${Number(byNumber[1])}`)))], total: 1, search: true }); }
        catch (error) { if ((error as GitHubError).status === 404) return json({ pulls: [], total: 0, search: true }); throw error; }
      }
      const terms = searchTerms(raw);
      if (!terms && state !== "merged") {
        const items = await request<Record<string, any>[]>(token, repoPath(repository, `/pulls?state=${state}&per_page=100&sort=updated&direction=desc`));
        return json({ pulls: items.map(pullSummary), total: items.length, search: false });
      }
      const qualifiers = [`repo:${repository.owner}/${repository.repo}`, "is:pr", ...(state === "open" ? ["is:open"] : state === "closed" ? ["is:closed", "is:unmerged"] : state === "merged" ? ["is:merged"] : []), terms].filter(Boolean).join(" ");
      const found = await request<Record<string, any>>(token, `/search/issues?q=${encodeURIComponent(qualifiers)}&sort=updated&order=desc&per_page=50`);
      const items = Array.isArray(found.items) ? found.items : [];
      return json({ pulls: items.map(searchSummary), total: Number(found.total_count ?? items.length), search: true });
    }
    if (compare && method === "GET") {
      const params = new URL(req.url).searchParams;
      const base = params.get("base"), head = params.get("head");
      if (!validBranch(base) || !validBranch(head) || base === head) return err(400, "Choose two different branches.");
      // validBranch limits refs to URL-safe characters and forbids "..", so "base...head" is unambiguous.
      const [diff, existing] = await Promise.all([
        request<Record<string, any>>(token, repoPath(repository, `/compare/${base}...${head}`)).catch((error: GitHubError) => { if (error.status === 404) return null; throw error; }),
        request<Record<string, any>[]>(token, repoPath(repository, `/pulls?state=open&per_page=5&head=${encodeURIComponent(`${repository.owner}:${head}`)}`)),
      ]);
      const open = existing.find((p) => p.base?.ref === base) ?? existing[0];
      if (!diff) return json({ found: false, existing: open ? { number: Number(open.number), title: String(open.title ?? ""), base: String(open.base?.ref ?? "") } : null });
      const files = Array.isArray(diff.files) ? diff.files : [];
      const commits = Array.isArray(diff.commits) ? diff.commits : [];
      return json({
        found: true, status: String(diff.status ?? ""), aheadBy: Number(diff.ahead_by ?? 0), behindBy: Number(diff.behind_by ?? 0), totalCommits: Number(diff.total_commits ?? commits.length),
        commits: commits.slice(-50).map((c: any) => {
          const message = String(c.commit?.message ?? "");
          const [subject = "", ...rest] = message.split("\n");
          return { sha: String(c.sha ?? ""), subject: subject.slice(0, 300), body: rest.join("\n").trim().slice(0, 2000), author: String(c.author?.login ?? c.commit?.author?.name ?? "unknown"), date: String(c.commit?.author?.date ?? "") };
        }),
        files: files.length, filesCapped: files.length >= 300,
        additions: files.reduce((n: number, f: any) => n + Number(f.additions ?? 0), 0), deletions: files.reduce((n: number, f: any) => n + Number(f.deletions ?? 0), 0),
        existing: open ? { number: Number(open.number), title: String(open.title ?? ""), base: String(open.base?.ref ?? "") } : null,
      });
    }
    if (template && method === "GET") {
      // GitHub looks for the default template in .github/, the root and docs/ (any case). Three listings in parallel, then one read.
      const dirs = [".github", "", "docs"];
      const listings = await Promise.all(dirs.map((dir) => request<Record<string, any>[]>(token, repoPath(repository, dir ? `/contents/${dir}` : "/contents")).catch(() => [])));
      let file: string | null = null;
      for (const listing of listings) {
        const hit = Array.isArray(listing) ? listing.find((f) => f?.type === "file" && /^pull_request_template\.md$/i.test(String(f.name ?? ""))) : undefined;
        if (hit && typeof hit.path === "string" && /^[A-Za-z0-9_.\/-]{1,200}$/.test(hit.path) && !hit.path.includes("..")) { file = hit.path; break; }
      }
      if (!file) return json({ template: null });
      const content = await request<Record<string, any>>(token, repoPath(repository, `/contents/${file}`));
      if (content.encoding !== "base64" || typeof content.content !== "string" || Number(content.size ?? 0) > 60_000) return json({ template: null });
      return json({ template: Buffer.from(content.content, "base64").toString("utf8").slice(0, 20_000) });
    }
    if (pullDetail && method === "GET") {
      const number = Number(pullDetail[3]);
      const [pull, issueComments, reviews, inlineComments, files] = await Promise.all([
        request<Record<string, any>>(token, repoPath(repository, `/pulls/${number}`)),
        request<Record<string, any>[]>(token, repoPath(repository, `/issues/${number}/comments?per_page=100`)),
        request<Record<string, any>[]>(token, repoPath(repository, `/pulls/${number}/reviews?per_page=100`)),
        request<Record<string, any>[]>(token, repoPath(repository, `/pulls/${number}/comments?per_page=100`)),
        request<Record<string, any>[]>(token, repoPath(repository, `/pulls/${number}/files?per_page=100`)),
      ]);
      const comments = [
        ...issueComments.map((x) => commentEvent("conversation", x)),
        ...reviews.filter((x) => x.body || x.state !== "COMMENTED").map((x) => commentEvent("review", x)),
        ...inlineComments.map((x) => commentEvent("inline", x)),
      ].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      return json({ pull: pullSummary(pull), comments, files: files.slice(0, 50).map((file) => {
        const patch = typeof file.patch === "string" ? file.patch : null;
        return { path: String(file.filename ?? ""), previousPath: file.previous_filename ? String(file.previous_filename) : null, status: String(file.status ?? "modified"), additions: Number(file.additions ?? 0), deletions: Number(file.deletions ?? 0), patch: patch?.slice(0, 24_000) ?? null, truncated: patch !== null && patch.length > 24_000 };
      }), filesTruncated: files.length > 50 });
    }
    if (pulls && method === "POST") {
      const body = await readJson(req);
      const title = typeof body?.title === "string" ? body.title.trim() : "";
      const head = body?.head, base = body?.base;
      if (!title || title.length > 256 || !validBranch(head) || !validBranch(base) || head === base || (body?.body !== undefined && (typeof body.body !== "string" || body.body.length > 65_000))) return err(400, "Enter a title, a pushed head branch and a different base branch.");
      const pull = await request<Record<string, any>>(token, repoPath(repository, "/pulls"), "POST", { title, head, base, body: body.body ?? "", draft: body.draft === true });
      audit(session.userId, "github_pr_created", `${repository.owner}/${repository.repo}#${pull.number}`, ip);
      return json({ pull: pullSummary(pull) }, 201);
    }
    if (pullComment && method === "POST") {
      const number = Number(pullComment[3]), operation = pullComment[4], body = await readJson(req);
      const text = typeof body?.body === "string" ? body.body.trim() : "";
      if (text.length > 65_000) return err(400, "That comment is too long.");
      if (!text && !(operation === "reviews" && body?.event === "APPROVE")) return err(400, "Write a comment first.");
      if (operation === "comments") {
        const created = await request<Record<string, any>>(token, repoPath(repository, `/issues/${number}/comments`), "POST", { body: text });
        audit(session.userId, "github_pr_comment", `${repository.owner}/${repository.repo}#${number}`, ip);
        return json({ comment: commentEvent("conversation", created) }, 201);
      }
      const event = body?.event;
      if (!["COMMENT", "APPROVE", "REQUEST_CHANGES"].includes(event)) return err(400, "Choose comment, approve, or request changes.");
      const review = await request<Record<string, any>>(token, repoPath(repository, `/pulls/${number}/reviews`), "POST", { ...(text ? { body: text } : {}), event });
      audit(session.userId, "github_pr_review", `${repository.owner}/${repository.repo}#${number} ${event}`, ip);
      return json({ comment: commentEvent("review", review) }, 201);
    }
  } catch (error) { return failure(error); }
  return null;
}
