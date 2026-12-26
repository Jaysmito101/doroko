import { describe } from "./input.ts";
import { LIST_MAX, address, available, capabilities, capability, childAddress, directChildren, groups, seenBy } from "./registry.ts";
import type { Action, Capability, Child, Session } from "./types.ts";
import { visualHint } from "./visualcue.ts";

/**
 * What an agent reads, built from the capability declarations, as a tree it walks only as far as it needs:
 *   GET /skill                       index: how to call, one line per capability (grouped in sections), pinned tools
 *   GET /skill/<capability>          when to use it, actions with inputs, answers, rules, example, and its children (or their groups)
 *   GET /skill/<capability>?group=g  one group of children
 *   GET /skill/<capability>/<name>   one child (one of the person's tools or skills)
 *   GET /skill.json                  the same tree for programs
 * MCP mirrors it with one tool, doroko: {path} reads any of these pages, {action, input} runs any address.
 */

export const skillUrl = (c: Capability) => `/skill/${c.id}`;
const httpCall = (c: Capability, a: Action) => `${a.method} ${c.base}${a.path}`;

const curl = (method: string, path: string, body?: Record<string, unknown>) => method === "POST"
  ? `curl -s -H "Authorization: Bearer $DOROKO_BRIDGE_TOKEN" -H "Content-Type: application/json" -d '${JSON.stringify(body ?? {})}' "$DOROKO_BRIDGE_URL${path}"`
  : `curl -s${method === "DELETE" ? " -X DELETE" : ""} -H "Authorization: Bearer $DOROKO_BRIDGE_TOKEN" "$DOROKO_BRIDGE_URL${path}"`;
const pwsh = (method: string, path: string, body?: Record<string, unknown>) => method === "POST"
  ? `Invoke-RestMethod -Method Post -Headers @{Authorization="Bearer $env:DOROKO_BRIDGE_TOKEN"} -ContentType application/json -Body '${JSON.stringify(body ?? {})}' "$env:DOROKO_BRIDGE_URL${path}"`
  : `Invoke-RestMethod${method === "DELETE" ? " -Method Delete" : ""} -Headers @{Authorization="Bearer $env:DOROKO_BRIDGE_TOKEN"} "$env:DOROKO_BRIDGE_URL${path}"`;

/** "37 tools in 5 groups" / "3 skills" / "" */
function childCount(c: Capability, s: Session): string {
  const all = c.children?.list(s) ?? [];
  if (!c.children) return "";
  if (!all.length) return `no ${c.children.noun}s yet`;
  const g = groups(all).length;
  return `${all.length} ${c.children.noun}${all.length === 1 ? "" : "s"}${g > 1 ? ` in ${g} groups` : ""}`;
}

export function rootSkill(s: Session): string {
  const example = s.hooks.mentor ? "/mentor" : "/context";
  const sections = new Map<string, string[]>();
  for (const c of capabilities(s)) {
    const ok = available(c, s), count = childCount(c, s);
    const line = `- [${c.id}](${skillUrl(c)}): ${ok ? c.summary : `not available in ${s.mode} mode`}${ok && count ? ` (${count})` : ""}`;
    (sections.get(c.section) ?? sections.set(c.section, []).get(c.section)!).push(line);
  }
  const direct = capabilities(s).flatMap((c) => directChildren(c, s).map((ch) => `- \`${childAddress(c, ch)}\`: ${ch.summary}`));
  return `# Doroko bridge

You were started by Doroko, the app the person uses to run coding agents from a phone or browser; they may not be watching your output.
This bridge is how you reach them and use what they set up for you: a small HTTP API on this machine that works only while this reply runs.
Read only the page you need: each capability below links its own short skill.

## How to call it
- Base URL: env \`DOROKO_BRIDGE_URL\`; every request needs \`Authorization: Bearer <DOROKO_BRIDGE_TOKEN>\`. Never print the token.
- bash: \`${curl("GET", example)}\`
- PowerShell: \`${pwsh("GET", example)}\` (in Windows PowerShell \`curl\` is not curl: use \`curl.exe\`)
- Bodies and answers are JSON. Errors are \`{"error", "skill"}\` with a 4xx status: the skill has the rule you hit. Every answer also has a \`Link: <skill>; rel="describedby"\` header.
- MCP server "doroko": one tool, \`doroko\`. \`{path}\` reads any page here; \`{action, input}\` runs any action by address (\`calendar.create\`, \`tools/<name>\`).

${[...sections].map(([title, lines]) => `## ${title}\n${lines.join("\n")}`).join("\n\n")}
${direct.length ? `\n## Ready to use\n${direct.join("\n")}\n` : ""}
Machine-readable: \`GET /skill.json\`.
`;
}

function actionBlock(c: Capability, a: Action): string[] {
  return [
    `### ${a.summary}`,
    `\`${httpCall(c, a)}\` · address \`${address(c, a)}\`${a.mcp ? ` · MCP \`${a.mcp}\`` : ""}`,
    ...(a.input?.length ? ["", ...a.input.map(describe)] : []),
    ...(a.answer ? ["", `Answer: ${a.answer}`] : []),
    "",
  ];
}

function childLines(c: Capability, list: Child[]) {
  return list.map((ch) => `- [${ch.name}](${skillUrl(c)}/${ch.name})${ch.pinned ? " (pinned)" : ""}: ${ch.summary}`);
}

/** One capability's skill; with `group`, just that group of its children. */
export function capabilitySkill(id: string, s: Session, group?: string): string | null {
  const c = seenBy(id, s);
  if (!c) return null;
  const all = c.children?.list(s) ?? [];
  if (group !== undefined) {
    const list = all.filter((ch) => ch.group === group);
    if (!c.children || !list.length) return null;
    return [`# ${c.title}: ${group}`, "", ...childLines(c, list), "", `Call one: \`${c.children.method} ${c.base}/<name>\` or MCP doroko {action: \`${c.id}/<name>\`}. Rules: [${c.id}](${skillUrl(c)})`].join("\n") + "\n";
  }
  const ok = available(c, s);
  const lines = [`# ${c.title}`, "", c.summary, ""];
  if (!ok) lines.push(`**Not available in ${s.mode} mode** (only in: ${c.modes!.join(", ")}). Calls answer 409.`, "");
  if (c.use.length) lines.push("## Use it for", ...c.use.map((x) => `- ${x}`), "");
  if (c.avoid.length) lines.push("## Not for", ...c.avoid.map((x) => `- ${x}`), "");
  lines.push("## Actions", "", ...c.actions.flatMap((a) => actionBlock(c, a)));
  if (c.rules.length) lines.push("## Rules (enforced)", ...c.rules.map((r) => `- ${r}`), "");
  if (c.example) {
    const a = c.actions.find((x) => address(c, x) === c.example!.action)!;
    lines.push("## Example", "```bash", curl(a.method, c.base + a.path, c.example.input), "```", "```powershell", pwsh(a.method, c.base + a.path, c.example.input), "```", `MCP: \`doroko\` {"action": "${c.example.action}", "input": ${JSON.stringify(c.example.input)}}`, "");
  }
  if (c.children) {
    const noun = c.children.noun;
    lines.push(`## The person's ${noun}s (${childCount(c, s)})`);
    if (all.length && all.length <= LIST_MAX) lines.push(...childLines(c, all));
    else if (all.length) lines.push(`Too many to list here; open a group:`, ...groups(all).map(([g, list]) => `- [${g}](${skillUrl(c)}?group=${g}) (${list.length})`));
    lines.push("", `Each has its own page: \`GET ${skillUrl(c)}/<name>\`. Call one: \`${c.children.method} ${c.base}/<name>\` or MCP doroko {action: \`${c.id}/<name>\`}.`, "");
  }
  const rel = [...c.related.map((r) => capability(r)).filter((x): x is Capability => !!x).map((r) => `[${r.id}](${skillUrl(r)})`), "[index](/skill)"];
  lines.push(`Related: ${rel.join(" · ")}`);
  return lines.join("\n") + "\n";
}

/** One child's page (one of the person's tools or skills). */
export function childSkill(capId: string, name: string, s: Session): string | null {
  const c = seenBy(capId, s);
  if (!c) return null;
  const ch = c.children?.list(s).find((x) => x.name === name);
  return ch ? ch.doc() : null;
}

/** The tree for programs. Children are listed by group (names and summaries only). */
export function catalog(s: Session) {
  return {
    auth: "Authorization: Bearer $DOROKO_BRIDGE_TOKEN",
    capabilities: capabilities(s).map((c) => ({
      id: c.id, section: c.section, title: c.title, summary: c.summary, available: available(c, s), skill: skillUrl(c), rules: c.rules,
      actions: c.actions.map((a) => ({ address: address(c, a), method: a.method, path: c.base + a.path, summary: a.summary, ...(a.mcp ? { mcp: a.mcp } : {}), inputs: a.input ?? [] })),
      ...(c.children ? { children: groups(c.children.list(s)).map(([g, list]) => ({ group: g, items: list.map((ch) => ({ name: ch.name, address: childAddress(c, ch), summary: ch.summary, pinned: ch.pinned, skill: `${skillUrl(c)}/${ch.name}` })) })) } : {}),
    })),
  };
}

/**
 * Hints for one message, only where the bridge would clearly help: nothing is added to an agent's context unless its message is about
 * something a capability does, so the always-sent instructions stay a short list of names. Each entry: what in a message points at it, and
 * the few words the agent sees.
 */
// Precise phrases only: a wrong hint costs more than none (the agent goes and reads a page it does not need), so ordinary words that
// also mean something in code ("show", "image", "table", "schedule", "revert") never trigger one on their own.
const CUES: [string, RegExp, string][] = [
  ["media", /\b(attach|send|deliver)\b.{0,60}\b(documents?|docs?|pdfs?|docx|reports?|images?|pictures?|screenshots?|markdown|md)\b/i, "media: use media.send with a workspace path to attach a document or image to this reply"],
  ["media", /\b(take a screenshot|screenshot of|screen ?shots? (of|from)|record (the|my) screen|screen recording|capture (the|my) (screen|window|display))\b/i, "media: capture the screen or a window and show it"],
  ["calendar", /\b(remind me|every (morning|evening|night|day|week|hour) at|tomorrow (morning|at)|schedule (it|this|that|a run)|in \d+ (minutes|hours|days)\b(?! ago))/i, "calendar: run work later or on a schedule"],
  ["notify", /\b(notify me|ping me when|let me know when|tell me when (it'?s|you'?re|it is) done|alert me when)\b/i, "notify: tell the person when it is done"],
  ["devices", /\b(on my (laptop|desktop|pc|server|mac|other (device|machine|computer))|on (the|my) other (device|machine|computer))\b/i, "devices, shell, remote: reach the person's other devices"],
  ["conversations", /\b(the other (agent|chat|conversation)|another (agent|chat|conversation)|(previous|earlier|other) (chat|conversation)s?)\b/i, "conversations: read, message, start or stop other conversations"],
  ["process", /\b(start|run|keep) (the |a )?dev server\b|\b(keep it running|run it in the background)\b/i, "process: a background process that outlives a command"],
  ["tunnel", /\b(port forward(ing)?|tunnel (the|a) port)\b/i, "tunnel: forward a port between devices"],
];
const words = (t: string) => new Set(t.toLowerCase().match(/[a-z0-9][a-z0-9-]{3,}/g) ?? []);
const COMMON = new Set(["this", "that", "with", "from", "your", "have", "what", "when", "will", "about", "into", "they", "them", "then", "than", "more", "some", "only", "also", "just", "like", "make", "does", "each", "file", "files", "code", "using", "used", "after", "before", "should", "would", "could", "there", "their", "here", "where", "which", "while", "other", "these", "those", "please", "thing"]);

/** A line for one message: capabilities it points at and the person's skills whose name or summary it shares words with. Empty when none. */
export function hints(s: Session, message: string): string {
  if (!message.trim()) return "";
  const caps = CUES.filter(([id, re]) => { const c = capability(id); return !!c && available(c, s) && re.test(message); }).map(([, , cue]) => cue);
  const visual = capability("visual");
  if (visual && available(visual, s)) {
    const hint = visualHint(message);
    if (hint) caps.push(hint);
  }
  const skills = capability("skills");
  const said = words(message);
  // a skill matches by its name (as written, or with spaces for - and _), or by at least two distinctive words of its summary
  const lower = ` ${message.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  const matched = skills && available(skills, s) ? (skills.children?.list(s) ?? []).filter((k) => {
    const name = k.name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (name.length >= 4 && lower.includes(` ${name} `)) return true;
    return [...words(k.summary)].filter((w) => !COMMON.has(w) && w.length >= 5 && said.has(w)).length >= 2;
  }).slice(0, 3).map((k) => childAddress(skills, k)) : [];
  if (!caps.length && !matched.length) return "";
  return `[Doroko, only if it fits: ${[...(matched.length ? [`the person's skills that may apply (read before starting): ${matched.join(", ")}`] : []), ...caps].join("; ")}.]`;
}

/** Added to every agent's instructions: capability names and counts, where the skills are; never the whole tree. */
export function preamble(s: Session): string {
  const caps = capabilities(s).filter((c) => available(c, s)).map((c) => { const n = childCount(c, s); return n && !n.startsWith("no ") ? `${c.id} (${n})` : c.id; });
  const direct = capabilities(s).flatMap((c) => directChildren(c, s).map((ch) => childAddress(c, ch)));
  // Short on purpose: it is in every model call. What fits a given message is pointed out with that message (hints), not here.
  return `Doroko bridge: reaches the person using Doroko (they may be on their phone) and their setup. Capabilities: ${caps.join(", ")}.` +
    `${direct.length ? ` Their tools: ${direct.join(", ")}.` : ""} ` +
    `MCP tool "doroko": no arguments for the index, {path: "<capability>"} for its rules (read before first use), {action, input} to run. ` +
    `Without MCP: HTTP at env DOROKO_BRIDGE_URL, header "Authorization: Bearer <DOROKO_BRIDGE_TOKEN>" (curl.exe on Windows), GET /skill for the index. Never print the token.`;
}

/** An MCP tool's description: what it does, the capability's rules, and where to read more. */
export function mcpDescription(c: Capability, what: string): string {
  return `${what}${c.rules.length ? ` Rules: ${c.rules.join(" ")}` : ""} More: doroko {path: "${c.id}"}.`;
}
