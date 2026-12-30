/** Where usage statistics go: an Umami (https://umami.is) and the website's ID there. Undefined when the two are not usable. */
export type Umami = { url: string; website: string };
export function umamiAt(at?: string, website?: string): Umami | undefined {
  let url: URL;
  try { url = new URL(at?.trim() ?? ""); } catch { return undefined; }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), base = url.origin + url.pathname.replace(/\/(script\.js)?$/, "");
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || !/^[\w.:/[\]-]+$/.test(base) || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(website?.trim() ?? "")) return undefined;
  return { url: base, website: website!.trim() };
}

/**
 * What a dashboard may report when its server keeps usage statistics (server/usage.ts), or the static version its host's (web/usage.ts). Only names from these lists ever leave a browser:
 * never an address with ids in it, a name, a message, a path or any other text. The server checks them against the same lists.
 */
export const PAGES = {
  "/welcome": "First page",
  "/chats": "Chats", "/chats/conversation": "Conversation", "/chats/new": "New chat", "/chats/agent": "Agent messages", "/notifications": "Notifications",
  "/devices": "Devices", "/device": "Device", "/device/tools": "Tools", "/device/logs": "Logs",
  "/workspace/files": "Files", "/workspace/git": "Git", "/workspace/agent": "Workspace agent",
  "/terminal": "Remote shell", "/browser": "Remote browser", "/desktop": "Remote desktop",
  "/calendar": "Calendar", "/learn": "Learn", "/agents": "Agents", "/usage": "Agent usage", "/account": "Account",
} as const;
export type Page = keyof typeof PAGES;

/** Which page an address shows, without what is on it. */
export function pageOf(parts: string[], q: URLSearchParams = new URLSearchParams()): Page {
  const [a, , c, , tab] = parts;
  if (a === "d") {
    if (c === "w") return tab === "agent" ? "/workspace/agent" : ["git", "changes", "history", "branches"].includes(tab ?? "") ? "/workspace/git" : "/workspace/files";
    return c === "tools" ? "/device/tools" : c === "logs" ? "/device/logs" : "/device";
  }
  if (a === "personalities") return "/agents";
  if (a && ["devices", "terminal", "browser", "desktop", "calendar", "learn", "usage", "account"].includes(a)) return ("/" + a) as Page;
  if (a === "inbox" || q.get("view") === "notifications") return "/notifications";
  if (a === "c") return "/chats/conversation";
  if (q.get("dm")) return "/chats/agent";
  return a === "new" || q.get("new") === "1" ? "/chats/new" : "/chats";
}

/**
 * Things someone does. The first ones by the request to a device that does it, so only requests that nothing but a person's own action makes:
 * not one the app also sends by itself (persona.put, chat.export) or to look something up (git.stash). The others are said by the page.
 */
export const FEATURES: Record<string, string> = {
  "chat.send": "Message sent", "chat.branch": "Side thread opened", "chat.import": "Chat imported", "chat.native.import": "Chat imported", "chat.undo": "Reply undone",
  "chat.answer": "Question answered", "chat.react": "Reaction added", "chat.queue.send": "Queued message sent now", "chat.stop": "Reply stopped", "chat.stopTurn": "Agent's reply stopped",
  "chat.resolve": "Side thread resolved or reopened", "chat.delete": "Chat deleted", "chat.compact": "Chat summed up", "chat.handedover": "Chat handed over",
  "chat.mentor": "Mentor Mode changed", "chat.autoContinue": "Auto-continue changed", "chat.checkpoint.restore": "Checkpoint restored",
  "desk.start": "Agent session started", "persona.scout": "Agent created with help", "persona.develop": "Agent developed with help", "persona.vote": "Agent rated", "channel.poll": "Poll used",
  "continuous.start": "Continuous task started", "continuous.approve": "Continuous task approved",
  "continuous.publish": "Proposal published", "continuous.reject": "Proposal rejected", "continuous.rework": "Proposal sent back",
  "git.commit": "Git commit", "git.push": "Git push", "git.pull": "Git pull", "git.merge": "Git merge", "git.checkout": "Git checkout",
  "git.fetch": "Git fetch", "git.branch.create": "Git branch created", "git.tag.create": "Git tag created", "git.revert": "Git revert", "git.cherrypick": "Git cherry-pick",
  "git.carry.apply": "Files handed over", "git.discard": "Git changes discarded", "git.resolve": "Git conflict resolved",
  "fs.write": "File saved", "fs.delete": "File deleted", "fs.rename": "File renamed", "fs.mkdir": "Folder created",
  "ws.add": "Workspace added", "ws.clone": "Repository cloned", "ws.remove": "Workspace removed", "tools.run": "Tool run", "tools.save": "Tool saved",
  "turn.set": "TURN relays changed", "meet.set": "Finding devices changed", "daemon.update": "Device update started",
  "schedule.save": "Calendar entry saved", "workspace.notes.save": "Note saved",
  // said by the static version only: elsewhere the server sees these itself, or nobody is signed in yet
  "account.click": "Create account clicked", "account.create": "Account created", "account.recover": "Account recovered", "device.command": "Install command copied", "device.add": "Device added",
  "welcome.try": "Sample tried", "welcome.open": "Open Doroko clicked", "welcome.source": "Source code clicked",
};
export const USAGE_AGENTS = ["claude-code", "codex", "opencode", "antigravity"];
export type Used = { page: Page } | { did: string; agent?: string };
export const MAX_USED = 30;

/** Reports from a browser, checked; null when anything in them is not on the lists. */
export function parseUsed(v: unknown): Used[] | null {
  if (!Array.isArray(v) || !v.length || v.length > MAX_USED) return null;
  const out: Used[] = [];
  for (const e of v) {
    if (typeof e?.page === "string" && Object.hasOwn(PAGES, e.page)) out.push({ page: e.page });
    else if (typeof e?.did === "string" && Object.hasOwn(FEATURES, e.did) && (e.agent === undefined || USAGE_AGENTS.includes(e.agent))) out.push({ did: e.did, ...(e.agent ? { agent: e.agent } : {}) });
    else return null;
  }
  return out;
}
