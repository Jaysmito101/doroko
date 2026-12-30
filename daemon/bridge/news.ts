import { usageNote } from "../usagenotes.ts";
import type { Session } from "./types.ts";

/** What an agent is told in the middle of its work: how its limits stand, and what the session itself has for it (hooks.news). Asking counts as telling. */
export async function newsFor(s: Session): Promise<string> {
  const usage = usageNote(s.owner, s.agent);
  let own = "";
  try { own = await s.hooks.news?.() ?? ""; } catch (e) { s.logger?.warn(`bridge: news failed: ${(e as Error).message.slice(0, 200)}`); }
  return [own, usage].filter(Boolean).join("\n\n");
}
/** The answer to a hook that runs before a tool, for Claude Code and Codex alike. */
export const beforeTool = (note: string) => note ? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: note } } : {};
