import { TOOL_NAME } from "../../shared/bridge.ts";
// first: the modules below reach back here through the chats they work on, and only this one may start that circle
import { CAPABILITIES } from "./capabilities/index.ts";
import { mentor } from "./capabilities/mentor.ts";
import { chat, chatWithAgents } from "./capabilities/chat.ts";
import { triggers, waitsOnly } from "./capabilities/triggers.ts";
import { cardWork, MIND } from "./capabilities/mind.ts";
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
const READ = ["list", "read", "threads", "shared", "profile"];
/** Reading earlier work helps a mentor. Messaging, starting or stopping other agents would get around the mode. */
const reading = (c: Capability): Capability => ({
  ...c, summary: "Read the person's other conversations and their learner profile across them.",
  use: ["Seeing how the person works, what they know and what they built elsewhere: start with chat.profile.", "The person refers to earlier work: find that conversation and read it."],
  rules: c.rules.filter(r => /^(Answers are|Reading other|Treat what)/.test(r)), actions: c.actions.filter(a => READ.includes(a.name)),
});
const coaching = [chat, waitsOnly, mentor, ...CAPABILITIES.filter(c => c !== chat && c !== triggers)].filter(c => ["mentor", "chat", "code", "visual", "progress", "usage", "ask", "plan", "review", "tools", "skills", "notes", "process", "checkpoint", "triggers", "media", "context"].includes(c.id)).map(c => c.id === "chat" ? reading(c) : c);
/** All an agent has (daemon/desks.ts): the same chat, triggers and ways to show and ask as any chat, and a worker for a workspace. Never the person's secrets, shell or files. */
export const minds = [...MIND, ...CAPABILITIES.filter((c) => ["ask", "plan", "notify", "progress", "visual", "code", "widget", "devices", "agents"].includes(c.id))];
const channelMinds = [...minds.map((c) => c.id === cardWork.id ? cardWork : c), ...CAPABILITIES.filter((c) => c.id === "tunnel")];
const withAgents = CAPABILITIES.map((c) => c === chat ? chatWithAgents : c);
/** A worker on a card reports to its agent when it ends. A question to the person would wait in a chat nobody has open. */
const workers = CAPABILITIES.filter((c) => !["ask", "plan", "review", "secret", "notify", "widget"].includes(c.id)).map((c) => c === triggers ? waitsOnly : c);
/** Every version of every capability; the first one with an id speaks for it where a session has none. */
const all = [...new Set([...withAgents, ...CAPABILITIES, mentor, ...MIND, cardWork, ...coaching])];
const byId = new Map([...all].reverse().map((c) => [c.id, c]));
export const capabilities = (s: Session) => s.hooks.mind ? (s.hooks.channelWork ? channelMinds : minds) : s.hooks.worker ? workers : s.hooks.mentor ? coaching : s.hooks.team ? withAgents : CAPABILITIES;
export const capability = (id: string) => byId.get(id);
/** A capability as this session sees it. */
export const seenBy = (id: string, s: Session) => capabilities(s).find((c) => c.id === id);
export const available = (c: Capability, s: Session) => !!seenBy(c.id, s) && (!c.modes || c.modes.includes(s.mode));
export const address = (c: Capability, a: Action) => `${c.id}.${a.name}`;
export const childAddress = (c: Capability, ch: Child) => `${c.id}/${ch.name}`;

export type Target = { cap: Capability; action: Action; child?: undefined } | { cap: Capability; child: Child; action?: undefined };

/** What an agent in a long session may still know from before there was one way to work. */
const BEFORE: Record<string, string> = { "helper.run": "work.start", "helper.wait": "work.look", "helper.stop": "work.stop" };
/** "triggers.schedule" or "tools/deploy". */
export function resolve(addr: string, s: Session): Target {
  if (s.hooks.mind) {
    addr = Object.hasOwn(BEFORE, addr) ? BEFORE[addr]! : addr;
    if (addr === "chat.work" || addr === "chat.workspaces") throw new ApiError(404, 'this is "work" now: work.start {"task", and "title" or "card"}, work.look {"card"}, work.tell, work.stop, work.review {"card", "pass", "text"}, work.share; work.look without a card shows the workspaces');
  }
  const dot = /^([a-z]{1,20})\.([a-z]{1,20})$/.exec(addr);
  if (dot) {
    const has = (c?: Capability) => c?.actions.some((a) => a.name === dot[2]), mine = seenBy(dot[1]!, s);
    const cap = has(mine) ? mine : all.find((c) => c.id === dot[1] && has(c)), action = cap?.actions.find((a) => a.name === dot[2]);
    if (cap && action) return { cap, action };
  }
  const slash = /^([a-z]{1,20})\/([a-z][a-z0-9_-]{0,39})$/.exec(addr);
  if (slash) {
    const cap = byId.get(slash[1]!), child = cap?.children?.list(s).find((c) => c.name === slash[2]);
    if (cap && child) return { cap, child };
    if (cap?.children) throw new ApiError(404, `no ${cap.children.noun} named "${slash[2]}" here (doroko {path: "${cap.id}"} lists them)`);
  }
  throw new ApiError(404, `unknown action "${addr}": use "<capability>.<action>" (e.g. triggers.schedule) or "<capability>/<name>" (e.g. tools/deploy); doroko with no arguments lists them`);
}

/** Run an action or child with raw input (already merged from path, query and body). */
export async function invoke(s: Session, t: Target, raw: Record<string, unknown>): Promise<unknown> {
  if (s.hooks.worker && !available(t.cap, s)) throw new ApiError(409, `Nobody follows this work live, so ${t.cap.title.toLowerCase()} is not available. Decide yourself, and put what the person should see or decide in your report.`);
  if (!available(t.cap, s)) throw new ApiError(409, `${t.cap.title} is not available in this session.`);
  if (t.action && !seenBy(t.cap.id, s)!.actions.includes(t.action)) throw new ApiError(409, `${address(t.cap, t.action)} is not available in this session.`);
  if (t.action) return t.action.run(s, parseInput(t.action.input, raw));
  return t.child.run(s, raw);
}

type Route = { cap: Capability; method: string; re: RegExp; params: string[]; target: (s: Session, m: RegExpExecArray) => Target };
const routes: Route[] = [];
for (const cap of all) {
  // exact paths before ones with parameters: "/conversations/threads" is not a conversation called "threads"
  for (const action of [...cap.actions].sort((a, b) => Number(a.path.includes("{")) - Number(b.path.includes("{")))) {
    const params: string[] = [];
    const src = (cap.base + action.path).replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{(\w+)\}/g, (_m, p: string) => { params.push(p); return "([^/]+)"; });
    routes.push({ cap, method: action.method, re: new RegExp(`^${src}$`), params, target: () => ({ cap, action }) });
  }
  if (cap.children) {
    const ch = cap.children;
    routes.push({
      cap, method: ch.method, re: new RegExp(`^${cap.base}/([a-z][a-z0-9_-]{0,39})$`), params: [],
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
  const fits = routes.filter((r) => r.method === method && r.re.test(path)), mine = capabilities(s);
  const r = fits.find((x) => mine.includes(x.cap)) ?? fits[0], m = r?.re.exec(path);
  return r && m ? { target: r.target(s, m), params: Object.fromEntries(r.params.map((p, i) => [p, decodeURIComponent(m[i + 1]!)])) } : null;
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
