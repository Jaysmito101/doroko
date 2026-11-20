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
  return data as T;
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

function pullSummary(p: Record<string, any>) {
  return {
    number: Number(p.number), title: String(p.title ?? "Untitled pull request"), body: String(p.body ?? ""), state: String(p.state ?? "open"),
    draft: !!p.draft, htmlUrl: String(p.html_url ?? ""), createdAt: String(p.created_at ?? ""), updatedAt: String(p.updated_at ?? ""),
    mergedAt: p.merged_at ? String(p.merged_at) : null, author: String(p.user?.login ?? "unknown"),
    head: { ref: String(p.head?.ref ?? ""), sha: String(p.head?.sha ?? ""), repo: p.head?.repo?.full_name ? String(p.head.repo.full_name) : null },
    base: { ref: String(p.base?.ref ?? "") }, mergeable: typeof p.mergeable === "boolean" ? p.mergeable : null,
    mergeableState: String(p.mergeable_state ?? "unknown"), changedFiles: Number(p.changed_files ?? 0), additions: Number(p.additions ?? 0), deletions: Number(p.deletions ?? 0),
  };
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
  const route = workspace ?? branchList ?? pulls ?? pullDetail ?? pullComment;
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
      const branches = await request<Record<string, any>[]>(token, repoPath(repository, "/branches?per_page=100"));
      return json({ branches: branches.map((b) => ({ name: String(b.name ?? ""), protected: !!b.protected, sha: String(b.commit?.sha ?? "") })) });
    }
    if (pulls && method === "GET") {
      const state = new URL(req.url).searchParams.get("state") ?? "open";
      if (!(["open", "closed", "all"] as const).includes(state as "open" | "closed" | "all")) return err(400, "Invalid pull request state.");
      const items = await request<Record<string, any>[]>(token, repoPath(repository, `/pulls?state=${state}&per_page=100&sort=updated&direction=desc`));
      return json({ pulls: items.map(pullSummary) });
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
        return { path: String(file.filename ?? ""), status: String(file.status ?? "modified"), additions: Number(file.additions ?? 0), deletions: Number(file.deletions ?? 0), patch: patch?.slice(0, 24_000) ?? null, truncated: patch !== null && patch.length > 24_000 };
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
      if (!text || text.length > 65_000) return err(400, "Write a comment first.");
      if (operation === "comments") {
        const created = await request<Record<string, any>>(token, repoPath(repository, `/issues/${number}/comments`), "POST", { body: text });
        audit(session.userId, "github_pr_comment", `${repository.owner}/${repository.repo}#${number}`, ip);
        return json({ comment: commentEvent("conversation", created) }, 201);
      }
      const event = body?.event;
      if (!["COMMENT", "APPROVE", "REQUEST_CHANGES"].includes(event)) return err(400, "Choose comment, approve, or request changes.");
      const review = await request<Record<string, any>>(token, repoPath(repository, `/pulls/${number}/reviews`), "POST", { body: text, event });
      audit(session.userId, "github_pr_review", `${repository.owner}/${repository.repo}#${number} ${event}`, ip);
      return json({ comment: commentEvent("review", review) }, 201);
    }
  } catch (error) { return failure(error); }
  return null;
}
