import { describe } from "./input.ts";
import { LIST_MAX, address, available, capabilities, capability, childAddress, directChildren, groups } from "./registry.ts";
import type { Action, Capability, Child, Session } from "./types.ts";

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
  const sections = new Map<string, string[]>();
  for (const c of capabilities()) {
    const ok = available(c, s), count = childCount(c, s);
    const line = `- [${c.id}](${skillUrl(c)}): ${ok ? c.summary : `not available in ${s.mode} mode`}${ok && count ? ` (${count})` : ""}`;
    (sections.get(c.section) ?? sections.set(c.section, []).get(c.section)!).push(line);
  }
  const direct = capabilities().flatMap((c) => directChildren(c, s).map((ch) => `- \`${childAddress(c, ch)}\`: ${ch.summary}`));
  return `# Doroko bridge

You were started by Doroko, the app the person uses to run coding agents from a phone or browser; they may not be watching your output.
This bridge is how you reach them and use what they set up for you: a small HTTP API on this machine that works only while this reply runs.
Read only the page you need: each capability below links its own short skill.

## How to call it
- Base URL: env \`DOROKO_BRIDGE_URL\`; every request needs \`Authorization: Bearer <DOROKO_BRIDGE_TOKEN>\`. Never print the token.
- bash: \`${curl("GET", "/context")}\`
- PowerShell: \`${pwsh("GET", "/context")}\` (in Windows PowerShell \`curl\` is not curl: use \`curl.exe\`)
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
  const c = capability(id);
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
  const c = capability(capId);
  const ch = c?.children?.list(s).find((x) => x.name === name);
  return ch ? ch.doc() : null;
}

/** The tree for programs. Children are listed by group (names and summaries only). */
export function catalog(s: Session) {
  return {
    auth: "Authorization: Bearer $DOROKO_BRIDGE_TOKEN",
    capabilities: capabilities().map((c) => ({
      id: c.id, section: c.section, title: c.title, summary: c.summary, available: available(c, s), skill: skillUrl(c), rules: c.rules,
      actions: c.actions.map((a) => ({ address: address(c, a), method: a.method, path: c.base + a.path, summary: a.summary, ...(a.mcp ? { mcp: a.mcp } : {}), inputs: a.input ?? [] })),
      ...(c.children ? { children: groups(c.children.list(s)).map(([g, list]) => ({ group: g, items: list.map((ch) => ({ name: ch.name, address: childAddress(c, ch), summary: ch.summary, pinned: ch.pinned, skill: `${skillUrl(c)}/${ch.name}` })) })) } : {}),
    })),
  };
}

/**
 * When to reach for a capability, in a few words: agents use what they are told about at the moment it helps, not what they would have to
 * look up first. Only available capabilities are mentioned (outside chat nobody can answer a question, so that one is left out).
 */
const CUES: Record<string, string> = {
  skills: "their instructions; read any matching the task first",
  tools: "their scripts and APIs",
  ask: "a choice or form instead of guessing",
  notify: "when long work ends or needs them",
  widget: "charts, previews, small forms inline",
  media: "screenshots, images, video",
  plan: "sign-off before big changes",
  calendar: "follow-ups, recurring work",
  devices: "their other devices",
  shell: "commands on another device",
  remote: "files on another device",
  conversations: "their other chats",
  notes: "workspace notes",
  process: "dev servers, watchers",
  checkpoint: "a restore point before risky steps",
};

/** Added to every agent's instructions: what exists and when to use it, where the skills are; never the whole tree. */
export function preamble(s: Session): string {
  const caps = capabilities().filter((c) => available(c, s)).map((c) => {
    const n = childCount(c, s), name = n && !n.startsWith("no ") ? `${c.id} (${n})` : c.id;
    return CUES[c.id] ? `${name}: ${CUES[c.id]}` : name;
  });
  const direct = capabilities().flatMap((c) => directChildren(c, s).map((ch) => childAddress(c, ch)));
  // Short on purpose: it is in every model call. Everything else is discovered when needed.
  return `Doroko bridge: reaches the person using Doroko (they may be on their phone) and their setup. Use it unasked whenever it helps. Capabilities: ${caps.join("; ")}.` +
    `${direct.length ? ` Their tools: ${direct.join(", ")}.` : ""} ` +
    `MCP tool "doroko": no arguments for the index, {path: "<capability>"} for its rules (read before first use), {action, input} to run. ` +
    `Without MCP: HTTP at env DOROKO_BRIDGE_URL, header "Authorization: Bearer <DOROKO_BRIDGE_TOKEN>" (curl.exe on Windows), GET /skill for the index. Never print the token.`;
}

/** An MCP tool's description: what it does, the capability's rules, and where to read more. */
export function mcpDescription(c: Capability, what: string): string {
  return `${what}${c.rules.length ? ` Rules: ${c.rules.join(" ")}` : ""} More: doroko {path: "${c.id}"}.`;
}
