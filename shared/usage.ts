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
  "/calendar": "Calendar", "/learn": "Learn", "/agents": "Agents", "/account": "Account",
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
  if (a && ["devices", "terminal", "browser", "desktop", "calendar", "learn", "account"].includes(a)) return ("/" + a) as Page;
  if (a === "inbox" || q.get("view") === "notifications") return "/notifications";
  if (a === "c") return "/chats/conversation";
  if (q.get("dm")) return "/chats/agent";
  return a === "new" || q.get("new") === "1" ? "/chats/new" : "/chats";
}

/** Things someone does on a device, by the request that does it. */
export const FEATURES: Record<string, string> = {
  "chat.send": "Message sent", "chat.branch": "Side thread opened", "chat.import": "Chat imported", "chat.native.import": "Chat imported", "chat.undo": "Reply undone",
  "desk.start": "Agent session started", "persona.scout": "Agent created with help", "continuous.start": "Continuous task started", "continuous.approve": "Continuous task approved",
  "git.commit": "Git commit", "git.push": "Git push", "git.pull": "Git pull", "git.merge": "Git merge", "git.checkout": "Git checkout",
  "fs.write": "File saved", "ws.add": "Workspace added", "ws.clone": "Repository cloned", "tools.run": "Tool run",
  "account.create": "Account created", "device.add": "Device added", // said by the static version only: elsewhere the server sees these itself
  "schedule.save": "Calendar entry saved", "workspace.notes.save": "Note saved",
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
