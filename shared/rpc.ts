// RPC contract between dashboard -> server -> daemon.
// Validated on BOTH the server and the daemon: the daemon never trusts the server.
// There is deliberately NO generic "run command" method; every operation is an explicit allowlisted verb.

export type RpcParams = Record<string, unknown>;

const ID = /^[A-Za-z0-9_-]{1,32}$/;
const HASH = /^[0-9a-f]{7,64}$/;
const CTRL = /[\x00-\x1f\x7f]/;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Relative path inside a workspace: forward slashes only, no "..", no absolute, no ".git" component. */
export function relPath(v: unknown, allowEmpty = false): string | null {
  if (typeof v !== "string" || v.length > 1024 || CTRL.test(v) || v.includes("\\")) return null;
  if (v === "") return allowEmpty ? "" : null;
  if (v.startsWith("/") || /^[A-Za-z]:/.test(v)) return null;
  const parts = v.split("/");
  for (const p of parts) if (p === "" || p === "." || p === ".." || p.toLowerCase() === ".git") return null;
  return parts.join("/");
}

/** Branch / ref names: conservative subset of git's rules; never starts with "-". */
export function refName(v: unknown): string | null {
  if (typeof v !== "string" || v.length < 1 || v.length > 200) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(v)) return null;
  if (v.includes("..") || v.includes("//") || v.endsWith("/") || v.endsWith(".lock") || v.endsWith(".") || v.includes("@{")) return null;
  return v;
}

const int = (v: unknown, min: number, max: number, dflt: number): number | null => {
  if (v === undefined) return dflt;
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
};

export const RPC_TIMEOUT_MS: Record<string, number> = {
  "git.fetch": 90_000, "git.pull": 90_000, "git.push": 90_000, "git.commit": 60_000,
};
export const RPC_DEFAULT_TIMEOUT_MS = 20_000;

/** Returns normalized params, or null if the call is not allowed / malformed. */
export function validateRpc(method: unknown, raw: unknown): RpcParams | null {
  if (typeof method !== "string") return null;
  const p = raw === undefined ? {} : raw;
  if (!isObj(p)) return null;
  const ws = (): string | null => (typeof p.ws === "string" && ID.test(p.ws) ? p.ws : null);

  switch (method) {
    case "agents.detect":
    case "ws.list":
      return {};
    case "ws.browse": {
      const path = p.path === undefined ? "" : p.path;
      if (typeof path !== "string" || path.length > 1024 || CTRL.test(path)) return null;
      if (p.hidden !== undefined && typeof p.hidden !== "boolean") return null;
      return { path, hidden: p.hidden === true };
    }
    case "ws.add": {
      if (typeof p.path !== "string" || !p.path || p.path.length > 1024 || CTRL.test(p.path)) return null;
      return { path: p.path };
    }
    case "ws.remove": { const w = ws(); return w ? { ws: w } : null; }
    case "ws.clone": {
      if (typeof p.url !== "string" || p.url.length > 300) return null;
      // https only, no embedded credentials, no odd characters
      if (!/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/[A-Za-z0-9._~\/-]+$/.test(p.url)) return null;
      return { url: p.url };
    }
    case "git.status":
    case "git.branches":
    case "git.fetch":
    case "git.pull":
    case "git.push": { const w = ws(); return w ? { ws: w } : null; }
    case "git.log": {
      const w = ws(); const limit = int(p.limit, 1, 100, 30); const skip = int(p.skip, 0, 100000, 0);
      const ref = p.ref === undefined ? undefined : refName(p.ref);
      if (!w || limit === null || skip === null || ref === null) return null;
      return { ws: w, limit, skip, ...(ref ? { ref } : {}) };
    }
    case "git.diff": {
      const w = ws();
      if (!w || (p.mode !== "working" && p.mode !== "staged" && p.mode !== "commit")) return null;
      const path = p.path === undefined ? undefined : relPath(p.path);
      if (path === null) return null;
      let commit: string | undefined;
      if (p.mode === "commit") { if (typeof p.commit !== "string" || !HASH.test(p.commit)) return null; commit = p.commit; }
      return { ws: w, mode: p.mode, ...(path ? { path } : {}), ...(commit ? { commit } : {}) };
    }
    case "git.stage":
    case "git.unstage":
    case "git.discard": {
      const w = ws();
      if (!w || !Array.isArray(p.paths) || p.paths.length < 1 || p.paths.length > 200) return null;
      const paths = p.paths.map((x) => relPath(x));
      if (paths.some((x) => x === null)) return null;
      return { ws: w, paths };
    }
    case "git.commit": {
      const w = ws();
      if (!w || typeof p.message !== "string") return null;
      const message = p.message.trim();
      if (!message || message.length > 4000 || message.includes("\0")) return null;
      return { ws: w, message };
    }
    case "git.checkout": {
      const w = ws(); const branch = refName(p.branch);
      return w && branch ? { ws: w, branch } : null;
    }
    case "git.branch.create": {
      const w = ws(); const name = refName(p.name);
      const from = p.from === undefined ? undefined : refName(p.from);
      if (!w || !name || from === null) return null;
      return { ws: w, name, ...(from ? { from } : {}) };
    }
    case "git.branch.delete":
    case "git.merge": {
      const w = ws(); const name = refName(p.name);
      return w && name ? { ws: w, name } : null;
    }
    case "fs.tree": {
      const w = ws(); const path = relPath(p.path === undefined ? "" : p.path, true);
      return w && path !== null ? { ws: w, path } : null;
    }
    case "fs.find": {
      const w = ws();
      if (!w || typeof p.q !== "string" || p.q.length < 1 || p.q.length > 100 || CTRL.test(p.q)) return null;
      return { ws: w, q: p.q };
    }
    case "git.stash": {
      const w = ws();
      return w && ["push", "pop", "count"].includes(p.action as string) ? { ws: w, action: p.action } : null;
    }
    case "git.grep": {
      const w = ws();
      if (!w || typeof p.q !== "string" || p.q.length < 2 || p.q.length > 100 || CTRL.test(p.q)) return null;
      return { ws: w, q: p.q };
    }
    case "fs.read": {
      const w = ws(); const path = relPath(p.path);
      return w && path ? { ws: w, path } : null;
    }
    case "agent.run": {
      const w = ws();
      if (!w || !["claude-code", "codex", "opencode"].includes(p.agent as string)) return null;
      // Prompt goes to the agent on stdin (never argv/shell). Newlines/tabs allowed, other control chars not.
      if (typeof p.prompt !== "string" || !p.prompt.trim() || p.prompt.length > 8000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.prompt)) return null;
      return { ws: w, agent: p.agent, prompt: p.prompt.trim() };
    }
    case "agent.poll": {
      if (typeof p.run !== "string" || !ID.test(p.run)) return null;
      const from = int(p.from, 0, 10_000_000, 0);
      return from === null ? null : { run: p.run, from };
    }
    case "agent.stop": return typeof p.run === "string" && ID.test(p.run) ? { run: p.run } : null;
    case "agent.list": return {};
    case "daemon.uninstall": return {};
    case "daemon.update": {
      if (p.force !== undefined && typeof p.force !== "boolean") return null;
      return { force: p.force === true };
    }
    default:
      return null;
  }
}

export type RpcResponse = { ok: true; result: unknown } | { ok: false; error: string };
