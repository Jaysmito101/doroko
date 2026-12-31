import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log.ts";
import { configDir } from "../paths.ts";
import { CAPABILITIES } from "./capabilities/index.ts";
import * as docs from "./docs.ts";
import { handle } from "./server.ts";
import { knownUsage } from "../agentusage.ts";
import { cmpVersion } from "../../shared/compareversion.ts";
import type { BridgeHooks, BridgeMode, Session } from "./types.ts";

/**
 * The Doroko bridge: how an agent Doroko started talks back to Doroko and the person (chat, triggers, ask, notify, progress, their tools and
 * skills, its context), over a small HTTP API on loopback and the same API as an MCP server.
 *
 * Layout:
 *   index.ts          sessions: open() one per agent process, its token, env, MCP config; close() when the process ends
 *   types.ts          Capability / Action / Child / Field: what every capability is declared with
 *   capabilities/     one module per capability (add one there and list it in capabilities/index.ts)
 *   registry.ts       addresses, HTTP routes and invocation, derived from the capabilities
 *   input.ts          input validation, MCP schemas and input docs, from the same Field declarations
 *   docs.ts           the skill tree (/skill, /skill/<capability>, groups, single tools), catalog and preamble
 *   server.ts, mcp.ts the two ways in (both go through the registry)
 *   toolstore.ts      the person's tools and skills (stored on the device); the calendar itself is on the server
 *
 * Security: listens on 127.0.0.1 only, on a random port. Every request needs the token of one live session (32 random bytes, handed to that
 * agent process in its environment, or in a 0600 file for MCP configuration; never on a command line or in the prompt). A token stops
 * working when its reply ends. Browsers and foreign Host headers are refused; bodies are capped; sessions are rate limited and every
 * capability that can bother the person has a per-reply budget.
 */
export type { BridgeHooks, BridgeMode, AskBlock } from "./types.ts";
export { minds } from "./registry.ts";
export { cardWork } from "./capabilities/mind.ts";
export { answer, waiting, deliverWidgetEvent, secretEntered, cancelWait } from "./capabilities/index.ts";

const sessions = new Map<string, Session>(); // sha256(token) -> session
const CLAUDE_HOOKS = "2.1.300"; // the first ones that call an address are older; this is where it was tried
const CODEX_HOOKS = "0.177.0"; // hooks that call an MCP tool: older ones refuse the setting
const MAX_SESSIONS = 16, SESSION_MAX_MS = 24 * 3600_000;
let server: ReturnType<typeof Bun.serve> | null = null;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const bridgeDir = () => join(configDir(), "bridge");

function ensureServer() {
  if (server) return server;
  try { for (const f of readdirSync(bridgeDir())) rmSync(join(bridgeDir(), f), { force: true }); } catch { /* none left over */ }
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 128 * 1024, idleTimeout: 0, fetch: (req) => handle(req, server!.port!, (t) => sessions.get(sha(t))) });
  return server;
}
export const url = () => `http://127.0.0.1:${ensureServer().port}`;

/** Start a bridge session for one agent process. Call close() when the process ends. */
export function open(o: { logger?: Logger; mode: BridgeMode; ws: string; cwd: string; agent: string; thread?: string; model?: string; effort?: string; owner?: string; hooks?: BridgeHooks }) {
  const base = url();
  for (const s of sessions.values()) if (Date.now() - s.createdAt > SESSION_MAX_MS) closeSession(s);
  if (sessions.size >= MAX_SESSIONS) closeSession([...sessions.values()].sort((a, b) => a.createdAt - b.createdAt)[0]!);
  const token = randomBytes(32).toString("base64url");
  const env = { DOROKO_BRIDGE_URL: base, DOROKO_BRIDGE_TOKEN: token };
  const id = randomBytes(6).toString("hex");
  const s: Session = { id, hash: sha(token), ...o, owner: o.owner ?? id, hooks: o.hooks ?? {}, env, createdAt: Date.now(), window: Date.now(), calls: 0, used: new Map() };
  sessions.set(s.hash, s);
  return {
    token, url: base, session: s,
    env: env as Record<string, string>,
    /** A few lines for the agent's instructions: what exists and where the skills are. */
    preamble: () => docs.preamble(s),
    /** A line for one message, only when it points at a capability or one of the person's skills (empty otherwise). */
    hints: (message: string) => docs.hints(s, message),
    /** A 0600 file for `claude --mcp-config`, removed when the session closes. */
    claudeMcpConfig: () => {
      if (s.mcpFile) return s.mcpFile;
      mkdirSync(bridgeDir(), { recursive: true, mode: 0o700 });
      s.mcpFile = join(bridgeDir(), `${s.id}.json`);
      writeFileSync(s.mcpFile, JSON.stringify({ mcpServers: { doroko: { type: "http", url: `${base}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 });
      try { chmodSync(s.mcpFile, 0o600); } catch {}
      return s.mcpFile;
    },
    /**
     * More for Claude Code's command line: before it uses a tool it asks the bridge whether there is something to tell it, so news reaches it in
     * the middle of long work. The token stays in the environment. Only for versions that know such hooks; when it fails, the work goes on.
     */
    claudeNews: (): string[] => cmpVersion(knownUsage("claude-code")?.version ?? "0", CLAUDE_HOOKS) < 0 ? [] : ["--settings", JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "http", url: `${base}/news`, timeout: 2, headers: { Authorization: "Bearer $DOROKO_BRIDGE_TOKEN" }, allowedEnvVars: ["DOROKO_BRIDGE_TOKEN"] }] }] } })],
    /** The same for Codex, over its connection to the bridge (which the caller sets up). The person's own hooks run as well. */
    codexNews: (): string[] => cmpVersion(knownUsage("codex")?.version ?? "0", CODEX_HOOKS) < 0 ? [] : ["-c", 'hooks.PreToolUse=[{hooks=[{type="mcp_tool",server="doroko",tool="doroko",input={path="news"},timeout=3}]}]'],
    /** The `mcp` section of an opencode config. */
    opencodeMcp: () => ({ doroko: { type: "remote", url: `${base}/mcp`, headers: { Authorization: `Bearer ${token}` }, enabled: true } }),
    close: () => closeSession(s),
  };
}
export type BridgeSession = ReturnType<typeof open>;

function closeSession(s: Session) {
  if (!sessions.delete(s.hash)) return;
  for (const c of CAPABILITIES) { try { c.onClose?.(s); } catch {} }
  if (s.mcpFile) rmSync(s.mcpFile, { force: true });
}

/** For tests. */
export function _reset() { for (const s of [...sessions.values()]) closeSession(s); server?.stop(true); server = null; }
