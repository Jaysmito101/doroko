import { DAEMON_VERSION } from "../../shared/version.ts";
import * as docs from "./docs.ts";
import { available, capabilities, directChildren, invoke, resolve, type Target } from "./registry.ts";
import { beforeTool, newsFor } from "./news.ts";
import { ApiError, MCP_CONTENT, type McpContentItem, type Session } from "./types.ts";

/**
 * MCP over streamable HTTP (JSON responses, stateless), mirroring the HTTP tree with ONE tool, so the bridge costs an agent almost nothing
 * until it needs it: every tool definition is re-sent with every model call. The agent discovers the rest as it goes:
 *   doroko {}                                   the index
 *   doroko {path: "<capability>"[, group]}      a capability's actions and rules, or "<capability>/<name>" for one of the person's tools
 *   doroko {action: "<capability>.<action>" | "<capability>/<name>", input: {...}}   run it
 * The older names (doroko_guide, doroko_call, pinned actions) still work for sessions that learned them.
 */
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

const TOOL = {
  name: "doroko",
  description: "Doroko bridge (reach the person, screen/window/video capture, send media, chats, triggers, tools). No arguments: index. {path}: docs. {action, input}: run.",
  inputSchema: { type: "object", properties: { action: { type: "string" }, input: { type: "object" }, path: { type: "string" }, group: { type: "string" } }, required: [] },
};

/** The one tool, described with what this session can actually do, by section, so an agent sees the capabilities in its tool list. */
function toolDescription(s: Session): string {
  const ids = capabilities(s).filter((c) => available(c, s)).map((c) => c.id);
  return `Doroko bridge: reach the person (maybe on their phone) and their setup: ${ids.join(", ")}. No arguments: index. {path}: a capability's rules. {action, input}: run.`;
}

function guide(s: Session, a: Record<string, unknown>): string {
  const path = typeof a.path === "string" ? a.path.replace(/^\/?(skill\/?)?/, "") : "";
  if (!path) return docs.rootSkill(s);
  const [capId, name] = path.split("/");
  const text = name ? docs.childSkill(capId!, name, s) : docs.capabilitySkill(capId!, s, typeof a.group === "string" && a.group ? a.group : undefined);
  if (!text) throw new ApiError(404, `nothing at "${path}"${a.group ? ` group "${a.group}"` : ""} (doroko_guide with no path lists everything)`);
  return text;
}

async function call(s: Session, name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === "doroko") return typeof args.action === "string" && args.action ? invoke(s, resolve(args.action, s), isObj(args.input) ? args.input : {}) : guide(s, args);
  if (name === "doroko_guide") return guide(s, args);
  let t: Target, input: Record<string, unknown>;
  if (name === "doroko_call") {
    t = resolve(String(args.action ?? ""), s);
    input = isObj(args.input) ? args.input : {};
  } else {
    input = args;
    const pinned = capabilities(s).flatMap((c) => c.actions.filter((a) => a.mcp === name).map((action) => ({ cap: c, action } as Target)))[0];
    const child = pinned ? undefined : capabilities(s).map((c) => ({ cap: c, child: directChildren(c, s).find((ch) => ch.name === name) })).find((x) => x.child);
    if (pinned) t = pinned; else if (child) t = child as Target; else throw new ApiError(404, `unknown tool "${name}"`);
  }
  return invoke(s, t, input);
}

export async function handle(s: Session, msg: unknown): Promise<unknown | null> {
  if (!isObj(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
  const id = msg.id;
  if (id === undefined) return null; // a notification (initialized, cancelled ...): nothing to answer
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const p = isObj(msg.params) ? msg.params : {};
  switch (msg.method) {
    case "initialize": {
      const want = typeof p.protocolVersion === "string" && VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : VERSIONS[0];
      return ok({ protocolVersion: want, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "doroko", version: DAEMON_VERSION }, instructions: docs.preamble(s) });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: [{ ...TOOL, description: toolDescription(s) }] });
    case "tools/call": {
      if (p.name === "doroko" && isObj(p.arguments) && p.arguments.path === "news" && !p.arguments.action) return ok({ content: [{ type: "text", text: JSON.stringify(beforeTool(await newsFor(s))) }] }); // codexNews in index.ts
      try {
        const r = await call(s, typeof p.name === "string" ? p.name : "", isObj(p.arguments) ? p.arguments : {});
        const extra = isObj(r) && Array.isArray((r as Record<symbol, unknown>)[MCP_CONTENT]) ? ((r as Record<symbol, unknown>)[MCP_CONTENT] as McpContentItem[]) : [];
        const note = await newsFor(s);
        return ok({ content: [{ type: "text", text: typeof r === "string" ? r : JSON.stringify(r) }, ...extra, ...(note ? [{ type: "text", text: note }] : [])], isError: isObj(r) && r.ok === false });
      } catch (e) {
        const c = e instanceof ApiError && typeof p.name === "string" ? capabilities(s).find((x) => x.actions.some((a) => a.mcp === p.name)) : undefined;
        return ok({ content: [{ type: "text", text: (e as Error).message + (c ? ` (rules: doroko {path: "${c.id}"})` : "") }], isError: true });
      }
    }
    case "resources/list": return ok({ resources: [] });
    case "prompts/list": return ok({ prompts: [] });
    default: return { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } };
  }
}

