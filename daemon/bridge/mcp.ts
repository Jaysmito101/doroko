import { DAEMON_VERSION } from "../../shared/version.ts";
import * as docs from "./docs.ts";
import { schema } from "./input.ts";
import { available, capabilities, directChildren, invoke, resolve, type Target } from "./registry.ts";
import { ApiError, type Session } from "./types.ts";

/**
 * MCP over streamable HTTP (JSON responses, stateless), mirroring the HTTP tree with a deliberately small tool list, so a device with many
 * tools does not flood the agent's context:
 *   - pinned actions (those that declare an `mcp` name: ask, notify, ...), only where available;
 *   - the person's tools while there are few, or the ones they pinned;
 *   - doroko_guide: read any skill page (the index, a capability, a group, one tool);
 *   - doroko_call: run any action or tool by address.
 */
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

function tools(s: Session) {
  const out: { name: string; description: string; inputSchema: unknown }[] = [];
  for (const c of capabilities()) {
    if (!available(c, s)) continue;
    for (const a of c.actions) if (a.mcp) out.push({ name: a.mcp, description: docs.mcpDescription(c, a.summary), inputSchema: schema(a.input) });
    for (const ch of directChildren(c, s)) out.push({ name: ch.name, description: docs.mcpDescription(c, ch.summary), inputSchema: schema(ch.input) });
  }
  out.push({
    name: "doroko_guide",
    description: `Read the Doroko bridge's skills. No path: the index. Path "<capability>" (${capabilities().map((c) => c.id).join(", ")}): its actions, rules and its tools or groups; add "group" to open one group; path "<capability>/<name>": one of the person's tools or skills.`,
    inputSchema: { type: "object", properties: { path: { type: "string" }, group: { type: "string" } }, required: [] },
  }, {
    name: "doroko_call",
    description: `Run any bridge action by address: "<capability>.<action>" (e.g. calendar.list, progress.set) or "<capability>/<name>" for the person's tools and skills (e.g. tools/deploy). Inputs are documented by doroko_guide.`,
    inputSchema: { type: "object", properties: { action: { type: "string" }, input: { type: "object" } }, required: ["action"] },
  });
  return out;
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
  if (name === "doroko_guide") return guide(s, args);
  let t: Target, input: Record<string, unknown>;
  if (name === "doroko_call") {
    t = resolve(String(args.action ?? ""), s);
    input = isObj(args.input) ? args.input : {};
  } else {
    input = args;
    const pinned = capabilities().flatMap((c) => c.actions.filter((a) => a.mcp === name).map((action) => ({ cap: c, action } as Target)))[0];
    const child = pinned ? undefined : capabilities().map((c) => ({ cap: c, child: directChildren(c, s).find((ch) => ch.name === name) })).find((x) => x.child);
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
    case "tools/list": return ok({ tools: tools(s) });
    case "tools/call": {
      try {
        const r = await call(s, typeof p.name === "string" ? p.name : "", isObj(p.arguments) ? p.arguments : {});
        return ok({ content: [{ type: "text", text: typeof r === "string" ? r : JSON.stringify(r) }], isError: isObj(r) && r.ok === false });
      } catch (e) {
        const c = e instanceof ApiError && typeof p.name === "string" ? capabilities().find((x) => x.actions.some((a) => a.mcp === p.name)) : undefined;
        return ok({ content: [{ type: "text", text: (e as Error).message + (c ? ` (rules: doroko_guide path "${c.id}")` : "") }], isError: true });
      }
    }
    case "resources/list": return ok({ resources: [] });
    case "prompts/list": return ok({ prompts: [] });
    default: return { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } };
  }
}

