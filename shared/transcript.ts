import { pollResult } from "./poll.ts";
import { unprompted, type Block, type Turn } from "./agentchat.ts";

/** The first of these fields a tool call carries as text. Long inputs arrive cut short (not valid JSON any more), so the field is then read from what is there. */
export function toolField(input: string, keys: string[]): string {
  let o: unknown;
  try { o = JSON.parse(input); } catch {
    if (!input.startsWith("{")) return "";
    for (const k of keys) {
      const m = new RegExp(`"${k}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(input);
      if (m) { try { return JSON.parse(m[1]!) as string; } catch { /* cut inside an escape */ } }
    }
    for (const k of keys) { // or the field is the very one that was cut: what there is of it
      const m = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\["\\\\/bfnrt]|\\\\u[0-9a-fA-F]{4})*)(?:\\\\(?:u[0-9a-fA-F]{0,3})?…?)?$`).exec(input);
      if (m?.[1]) { try { return JSON.parse(`"${m[1]}"`) as string; } catch { /* not text after all */ } }
    }
    return "";
  }
  if (!o || typeof o !== "object") return "";
  for (const k of keys) {
    const v = (o as Record<string, unknown>)[k];
    if (typeof v === "string" && v) return v;
    if (Array.isArray(v) && v.length) return v.join(" ");
  }
  return "";
}

/** The one argument worth showing for a tool call: a path, a pattern, a command… */
export function toolSummary(input: string): string {
  const first = (v: string) => v.split("\n")[0]!.slice(0, 160);
  const known = toolField(input, ["file_path", "filePath", "path", "pattern", "command", "cmd", "query", "url", "description", "title", "question", "prompt"]);
  if (known) return first(known);
  try {
    const o = JSON.parse(input) as unknown;
    if (typeof o === "string") return first(o);
    const any = o && typeof o === "object" ? Object.values(o).find((v) => typeof v === "string" && v) : undefined;
    return typeof any === "string" ? first(any) : "";
  } catch { return input.startsWith("{") ? "" : first(input); }
}

function blockLine(b: Block): string | null {
  switch (b.k) {
    case "text": return b.text.trim() || null;
    case "tool": { const s = toolSummary(b.input); return `> Tool: ${b.name}${s ? " " + s : ""}${b.status === "error" ? " (failed)" : ""}`; }
    case "error": return `> Error: ${b.text}`;
    case "ask": {
      if (b.kind === "secret") return `> Asked the person for a secret (${b.secret?.name ?? b.title}): ${b.state === "answered" ? `saved to ${b.secret?.file}` : `(${b.state})`}`;
      const what = b.kind === "plan" ? "Proposed a plan" : b.kind === "review" ? "Asked for a review of" : b.kind === "form" ? "Asked the person to fill in a form" : "Asked the person";
      return `> ${what}: ${b.title ?? b.question}\n> Answer: ${b.state === "answered" ? b.answer : `(${b.state === "open" ? "not answered yet" : b.state})`}`;
    }
    case "notice": return `> Notified: ${b.title}${b.body ? " " + b.body : ""}`;
    case "scheduled": return `> Scheduled: ${b.title} (${new Date(b.at).toISOString()})`;
    case "progress": return null;
    case "helper": return `> Had a helper work on: ${b.task.split("\n")[0]!.slice(0, 200)} (${b.state})`;
    case "widget": return `> Showed a widget: ${b.title}`;
    case "media": return `> Sent ${b.kind}: ${b.name}${b.caption ? ` (${b.caption})` : ""}`;
    case "process": return `> Background process: ${b.name} (${b.state}${b.code !== undefined && b.code !== null ? `, exit ${b.code}` : ""})`;
    case "checkpoint": return `> Checkpoint: ${b.name}${b.restoredAt ? " (restored)" : ""}`;
    case "poll": return `> Poll #${b.id} (${b.closedAt ? "closed" : "open"}): ${pollResult(b)}`;
    case "wait": return `> Waited for ${b.what}: ${b.state}`;
  }
}

/**
 * A conversation as Markdown, for sharing it with another agent (a calendar task's context, a handover). Your messages and the agent's
 * text in full, one line per tool call (never tool output). When `max` is given, the oldest turns are dropped to fit, and it says so.
 */
export function transcriptMarkdown(meta: { title: string; agent: string; device?: string; workspace?: string; model?: string; effort?: string }, turns: Turn[], max?: number, /** Gets the ones that fitted. */ used?: Turn[]): string {
  const head = `# ${meta.title}\n\nConversation with ${meta.agent}${meta.device ? ` on ${meta.device}` : ""}${meta.workspace ? `, workspace ${meta.workspace}` : ""}. Next replies use ${meta.model ? `${meta.model}${meta.effort ? `, ${meta.effort}` : ""}` : "the agent's default model"}.\n`;
  const kept = turns.filter((t) => !t.presence && !(t.participating && t.quiet && !t.blocks.length));
  const parts = kept.map((t) => {
    if (t.message) return `## You (${new Date(t.startedAt).toISOString()})\n\n${[t.prompt.trim(), ...t.blocks.flatMap((b) => b.k === "poll" ? [blockLine(b)] : [])].join("\n\n")}\n`;
    const out = [...(unprompted(t) ? [] : [`## You (${new Date(t.startedAt).toISOString()})${t.via ? ` [${t.via}]` : ""}`, "", t.prompt.trim(), ""]), ...(t.via === "call" ? ["_Answered in a side thread._", ""] : [`## ${t.guest && t.persona ? t.persona.name : "Agent"}${t.via === "persona" ? " (wrote first)" : ""}${t.model ? ` (${t.model}${t.effort ? `, ${t.effort}` : ""})` : ""}`, ""])];
    for (const b of t.blocks) { const l = blockLine(b); if (l) out.push(l, ""); }
    if (t.state === "stopped") out.push("_Stopped._", "");
    if (t.state === "error") out.push("_Ended with an error._", "");
    return out.join("\n");
  });
  if (max === undefined) used?.push(...kept);
  if (max === undefined) return head + "\n" + parts.join("\n");
  let body = "", dropped = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (head.length + body.length + parts[i]!.length + 80 > max) { dropped = i + 1; break; }
    body = parts[i] + "\n" + body; used?.push(kept[i]!);
  }
  const note = dropped ? `\n_(${dropped} earlier message${dropped === 1 ? "" : "s"} left out to fit.)_\n` : "";
  return (head + note + "\n" + body).slice(0, max);
}
