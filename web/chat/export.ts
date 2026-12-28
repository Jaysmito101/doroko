import { unprompted, type Turn } from "../../shared/agentchat.ts";

/**
 * A conversation as plain markdown, for pasting into a ticket, a PR or notes: who said what, the agent's text as written, and a one-line
 * note for each tool call (name and what it touched, never the tool's output, which can be long and may contain file contents).
 */
export function conversationMarkdown(title: string, agent: string, turns: Turn[], toolSummary: (input: string) => string): string {
  const visible = turns.filter((t) => !t.presence && !(t.participating && t.quiet && !t.blocks.length));
  const out: string[] = [`# ${title}`, "", `_${agent}, ${visible.length} message${visible.length === 1 ? "" : "s"}_`, ""];
  for (const t of visible) {
    if (!unprompted(t)) out.push("## You", "", t.prompt.trim(), "");
    if (t.attachments.length) out.push(`_Attached: ${t.attachments.map((a) => a.name).join(", ")}_`, "");
    if (t.message) continue;
    if (t.via === "call") { out.push("_Answered in a side thread._", ""); continue; }
    out.push(`## ${t.guest && t.persona ? t.persona.name : "Agent"}`, "");
    for (const b of t.blocks) {
      if (b.k === "text") { if (b.text.trim()) out.push(b.text.trim(), ""); }
      else if (b.k === "tool") out.push(`> Tool: ${b.name}${toolSummary(b.input) ? " " + toolSummary(b.input) : ""}${b.status === "error" ? " (failed)" : ""}`, "");
      else if (b.k === "error") out.push(`> Error: ${b.text}`, "");
      else if (b.k === "ask") out.push(`> Question: ${b.question}`, `> Answer: ${b.state === "answered" ? b.answer : `(${b.state})`}`, "");
      else if (b.k === "notice") out.push(`> **${b.title}**${b.body ? " " + b.body : ""}`, "");
      else if (b.k === "widget") out.push(`> Widget: ${b.title}`, "");
      else if (b.k === "scheduled") out.push(`> Scheduled: ${b.title} (${new Date(b.at).toLocaleString()})`, "");
    }
    if (t.state === "stopped") out.push("_Stopped._", "");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
