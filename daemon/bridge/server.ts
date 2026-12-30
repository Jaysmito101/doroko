import * as docs from "./docs.ts";
import * as mcp from "./mcp.ts";
import { capabilityForPath, invoke, route } from "./registry.ts";
import { ApiError, type Session } from "./types.ts";
import { usageNote } from "../usagenotes.ts";

/**
 * The HTTP side. Security first, then routing:
 *   - loopback only (the listener binds 127.0.0.1) and only our own Host header (no DNS rebinding);
 *   - no browsers (an Origin or Sec-Fetch-Site header is refused), so no web page can drive it;
 *   - a live session's bearer token on every request; a rate limit per session; bodies capped by the listener (128 KB: a widget is a small page).
 * Every answer links its skill (`Link: </skill/<capability>>; rel="describedby"`), and errors name it.
 */
const RATE = 300;
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const json = (v: unknown, status = 200, extra: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
const markdown = (text: string, extra: Record<string, string> = {}) => new Response(text, { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store", ...extra } });

export async function handle(req: Request, port: number, lookup: (token: string) => Session | undefined): Promise<Response> {
  const host = req.headers.get("host") ?? "";
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json({ error: "bad host" }, 421);
  if (req.headers.get("origin") || req.headers.get("sec-fetch-site")) return json({ error: "browsers may not call the bridge" }, 403);
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.headers.get("authorization") ?? "");
  const s = m ? lookup(m[1]!) : undefined;
  if (!s) return json({ error: "missing or expired token (it only works while the reply that received it is running)" }, 401);
  // Claude Code is about to use a tool (claudeNews in index.ts). What it is about to do is not looked at, except whether a helper of its own does it: that one plans nothing.
  if (req.method === "POST" && new URL(req.url).pathname === "/news") {
    const inside = await req.json().then((x) => isObj(x) && !!x.agent_id, () => true), note = inside ? "" : usageNote(s.owner, s.agent);
    return json(note ? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: note } } : {});
  }
  const now = Date.now();
  if (now - s.window > 60_000) { s.window = now; s.calls = 0; }
  if (++s.calls > RATE) return json({ error: "slow down" }, 429);

  const u = new URL(req.url);
  const path = u.pathname.replace(/\/+$/, "") || "/";
  const method = req.method;
  let body: Record<string, unknown> = {};
  if (method === "POST") {
    const raw = await req.text();
    if (raw.trim()) {
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return json(path === "/mcp" ? { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } } : { error: "body must be JSON", skill: "/skill" }, 400); }
      if (path === "/mcp") {
        if (Array.isArray(parsed)) {
          const out = (await Promise.all(parsed.slice(0, 20).map((x) => mcp.handle(s, x)))).filter((x) => x !== null);
          return out.length ? json(out) : new Response(null, { status: 202 });
        }
        const r = await mcp.handle(s, parsed);
        return r === null ? new Response(null, { status: 202 }) : json(r);
      }
      if (!isObj(parsed)) return json({ error: "body must be a JSON object", skill: "/skill" }, 400);
      body = parsed;
    }
  }
  if (path === "/mcp") return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "use POST" } }, 405);

  // ---- the docs tree ----
  if (method === "GET" && (path === "/" || path === "/skill")) return markdown(docs.rootSkill(s));
  if (method === "GET" && path === "/skill.json") return json(docs.catalog(s));
  const sk = /^\/skill\/([a-z]{1,20})(?:\/([a-z][a-z0-9_-]{0,39}))?$/.exec(path);
  if (method === "GET" && sk) {
    const group = u.searchParams.get("group") ?? undefined;
    const text = sk[2] ? docs.childSkill(sk[1]!, sk[2], s) : docs.capabilitySkill(sk[1]!, s, group);
    return text ? markdown(text) : json({ error: `nothing at ${path}${group ? `?group=${group}` : ""}`, skill: "/skill" }, 404);
  }

  // ---- actions and children ----
  const cap = capabilityForPath(path);
  const skill = cap ? docs.skillUrl(cap) : "/skill";
  let link = { link: `<${skill}>; rel="describedby"` };
  try {
    const r = route(method, path, s);
    if (!r) throw new ApiError(404, cap ? `no ${method} ${path} (see ${skill})` : "not found (GET /skill is the index)");
    if (r.target.child) link = { link: `<${skill}/${r.target.child.name}>; rel="describedby"` };
    const input = r.target.child ? body : { ...Object.fromEntries(u.searchParams), ...body, ...r.params };
    const out = await invoke(s, r.target, input);
    const isMarkdown = r.target.action ? r.target.action.markdown : r.target.cap.children?.markdown;
    if (isMarkdown && typeof out === "string") return markdown(out, link);
    const note = isObj(out) ? usageNote(s.owner, s.agent) : "";
    return json(note ? { ...(out as object), note_from_doroko: note } : out, 200, link);
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.message, skill }, e.status, link);
    s.logger?.warn(`bridge: ${method} ${path} failed: ${(e as Error).message.slice(0, 200)}`);
    return json({ error: (e as Error).message.slice(0, 300), skill }, 500, link);
  }
}
