import { TOOL_NAME } from "../../shared/bridge.ts";
import { mentor } from "./capabilities/mentor.ts";
import { personality } from "./capabilities/personality.ts";
import { team } from "./capabilities/team.ts";
import { MIND, directRoom } from "./capabilities/mind.ts";
import { CAPABILITIES } from "./capabilities/index.ts";
import { parseInput } from "./input.ts";
import { ApiError, type Action, type Capability, type Child, type Session } from "./types.ts";

/**
 * The tree of capabilities, and the one place that resolves an address or an HTTP route to something runnable. HTTP, MCP and the docs
 * all go through here, so they always agree.
 */

/** A capability with at most this many children shows them all directly (own MCP tools, named in the preamble); past it, only pinned ones. */
export const AUTO_DIRECT_MAX = 5;
/** A capability's skill lists children one by one up to this many; past it, it lists groups and each group gets its own page. */
export const LIST_MAX = 15;

// Both transports use the same allowlist. A mentor may do work itself, but not hand it to other agents or devices.
const all = [...CAPABILITIES, mentor, personality, team, ...MIND];
const READ = ["list", "read", "threads", "shared", "profile"];
/** Reading earlier work helps a mentor. Messaging, starting or stopping other agents would get around the mode. */
const reading = (c: Capability): Capability => ({
  ...c, summary: "Read the person's other conversations and their learner profile across them.",
  use: ["Seeing how the person works, what they know and what they built elsewhere: start with conversations.profile.", "The person refers to earlier work: find that conversation and read it."],
  rules: c.rules.filter(r => /^(Answers are|Reading other|Treat what)/.test(r)), actions: c.actions.filter(a => READ.includes(a.name)),
});
const coaching = all.filter(c => ["mentor", "conversations", "code", "visual", "progress", "usage", "ask", "plan", "review", "tools", "skills", "notes", "process", "checkpoint", "wait", "media", "context"].includes(c.id)).map(c => c.id === "conversations" ? reading(c) : c);
/** What an agent learns is in files of its own (daemon/roomnotes.ts): here is only how it speaks and works. */
const voice: Capability = { ...personality, summary: "The voice you speak with: read your method, or let the voice develop. What you learned is in your room: notes/lessons.md.", use: personality.use.filter((u) => /^personality\.(skill|learn)/.test(u)), rules: personality.rules.filter((r) => /^(A voice|Always an original)/.test(r)), related: ["room"], example: { action: "personality.skill", input: {} }, actions: personality.actions.filter((a) => ["current", "skill", "learn", "update"].includes(a.name)) };
/** All an agent has (daemon/desks.ts). Nothing here reads or writes a file outside its own room, runs a command or starts anything but its helper. */
const minds = [...MIND, team, ...CAPABILITIES.filter((c) => ["ask", "notify", "progress"].includes(c.id)), voice];
const byId = new Map(all.map((c) => [c.id, c]));
const direct = minds.map((c) => c.id === "room" ? directRoom : c);
export const capabilities = (s: Session) => { if (s.hooks.mind) return s.hooks.mind.direct ? direct : minds; const list = s.hooks.mentor ? coaching : CAPABILITIES; return [...list, ...(s.hooks.persona ? [personality] : []), ...(s.hooks.team && !s.hooks.mentor ? [team] : [])]; };
export const capability = (id: string) => byId.get(id);
/** A capability as this session sees it. */
export const seenBy = (id: string, s: Session) => capabilities(s).find((c) => c.id === id);
export const available = (c: Capability, s: Session) => !!seenBy(c.id, s) && (!c.modes || c.modes.includes(s.mode));
export const address = (c: Capability, a: Action) => `${c.id}.${a.name}`;
export const childAddress = (c: Capability, ch: Child) => `${c.id}/${ch.name}`;

export type Target = { cap: Capability; action: Action; child?: undefined } | { cap: Capability; child: Child; action?: undefined };

/** "calendar.create" or "tools/deploy". */
export function resolve(addr: string, s: Session): Target {
  const dot = /^([a-z]{1,20})\.([a-z]{1,20})$/.exec(addr);
  if (dot) {
    const cap = byId.get(dot[1]!), action = cap?.actions.find((a) => a.name === dot[2]);
    if (cap && action) return { cap, action };
  }
  const slash = /^([a-z]{1,20})\/([a-z][a-z0-9_-]{0,39})$/.exec(addr);
  if (slash) {
    const cap = byId.get(slash[1]!), child = cap?.children?.list(s).find((c) => c.name === slash[2]);
    if (cap && child) return { cap, child };
    if (cap?.children) throw new ApiError(404, `no ${cap.children.noun} named "${slash[2]}" here (doroko {path: "${cap.id}"} lists them)`);
  }
  throw new ApiError(404, `unknown action "${addr}": use "<capability>.<action>" (e.g. calendar.create) or "<capability>/<name>" (e.g. tools/deploy); doroko with no arguments lists them`);
}

/** Run an action or child with raw input (already merged from path, query and body). */
export async function invoke(s: Session, t: Target, raw: Record<string, unknown>): Promise<unknown> {
  if (!available(t.cap, s)) throw new ApiError(409, `${t.cap.title} is not available in this session.`);
  if (t.action && !seenBy(t.cap.id, s)!.actions.includes(t.action)) throw new ApiError(409, `${address(t.cap, t.action)} is not available in this session.`);
  if (t.action) return t.action.run(s, parseInput(t.action.input, raw));
  return t.child.run(s, raw);
}

type Route = { method: string; re: RegExp; params: string[]; target: (s: Session, m: RegExpExecArray) => Target };
const routes: Route[] = [];
for (const cap of all) {
  // exact paths before ones with parameters: "/conversations/threads" is not a conversation called "threads"
  for (const action of [...cap.actions].sort((a, b) => Number(a.path.includes("{")) - Number(b.path.includes("{")))) {
    const params: string[] = [];
    const src = (cap.base + action.path).replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{(\w+)\}/g, (_m, p: string) => { params.push(p); return "([^/]+)"; });
    routes.push({ method: action.method, re: new RegExp(`^${src}$`), params, target: () => ({ cap, action }) });
  }
  if (cap.children) {
    const ch = cap.children;
    routes.push({
      method: ch.method, re: new RegExp(`^${cap.base}/([a-z][a-z0-9_-]{0,39})$`), params: [],
      target: (s, m) => {
        if (!TOOL_NAME.test(m[1]!)) throw new ApiError(404, "not found");
        const child = ch.list(s).find((c) => c.name === m[1]);
        if (!child) throw new ApiError(404, `no ${ch.noun} named "${m[1]}" here (GET ${cap.base} lists them)`);
        return { cap, child };
      },
    });
  }
}

/** The target of an HTTP request, with its path parameters, or null when no route matches. */
export function route(method: string, path: string, s: Session): { target: Target; params: Record<string, string> } | null {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.re.exec(path);
    if (m) return { target: r.target(s, m), params: Object.fromEntries(r.params.map((p, i) => [p, decodeURIComponent(m[i + 1]!)])) };
  }
  return null;
}

/** The capability a path belongs to (for skill links on answers, even when the call failed). */
export const capabilityForPath = (path: string) => all.find((c) => path === c.base || path.startsWith(c.base + "/"));

/** Children shown directly: all of them while there are few, otherwise only pinned ones. */
export function directChildren(c: Capability, s: Session): Child[] {
  const all = c.children?.list(s) ?? [];
  return all.length <= AUTO_DIRECT_MAX ? all : all.filter((x) => x.pinned);
}

/** Children by group, groups sorted, "general" first. */
export function groups(children: Child[]): [string, Child[]][] {
  const m = new Map<string, Child[]>();
  for (const c of children) (m.get(c.group) ?? m.set(c.group, []).get(c.group)!).push(c);
  return [...m].sort(([a], [b]) => (a === "general" ? -1 : b === "general" ? 1 : a.localeCompare(b)));
}
