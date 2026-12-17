import { BRIDGE_LIMITS as L, type CustomTool } from "../shared/bridge.ts";

/**
 * Documentation the bridge gives an agent, as small linked skills instead of one long guide:
 *   GET /skill              the root skill: what the bridge is, how to call it, and an index of topics (each with its endpoints and key rule)
 *   GET /skill/<topic>      one topic: when to use it, endpoints, inputs, answer, rules, examples
 *   GET /skill/tools/<name> one tool the person defined
 *   GET /skill.json         the same catalog for programs (endpoints, MCP tool names, rules, skill links)
 * Every rule here is written from the limits the bridge enforces (BRIDGE_LIMITS), and every API answer links back to its topic
 * (a `Link: <...>; rel="describedby"` header, and a "skill" field on errors), so an agent that hits a rule can read why.
 */

export type DocMode = "chat" | "run" | "continuous";
export type DocCtx = { mode: DocMode; tools: CustomTool[]; skills: CustomTool[] };
type Field = { name: string; type: string; required?: boolean; desc: string };
type Endpoint = { method: "GET" | "POST" | "DELETE"; path: string; mcp?: string; desc: string };
export type Topic = {
  id: string; title: string; summary: string;
  modes?: DocMode[];
  use: string[]; avoid: string[];
  endpoints: Endpoint[];
  fields?: Field[];
  answer: string;
  rules: string[];
  example?: { path: string; body?: Record<string, unknown>; mcp?: string };
  related: string[];
};

export const TOPICS: Topic[] = [
  {
    id: "ask", title: "Ask the person", summary: "Show a question card (buttons and/or a text box) and wait for the answer.",
    modes: ["chat"],
    use: ["A decision you cannot sensibly make yourself (deploy now? which of two designs? delete these files?).", "Missing information only the person has (a name, a credential location, a preference)."],
    avoid: ["Confirming routine steps or asking permission for normal work.", "Questions you could answer by reading the code or docs.", "Status updates: use notify."],
    endpoints: [
      { method: "POST", path: "/ask", mcp: "doroko_ask", desc: "Ask; waits up to ~100 s for the answer" },
      { method: "GET", path: "/ask/{id}", mcp: "doroko_ask_wait", desc: "Keep waiting (up to ~100 s per call)" },
    ],
    fields: [
      { name: "question", type: "string", required: true, desc: `The question, short and self-contained (max ${L.question} chars).` },
      { name: "options", type: "string[]", desc: `Up to ${L.options} buttons (max ${L.option} chars each). Put the recommended one first.` },
      { name: "allowText", type: "boolean", desc: "Also offer a text box. Always true when there are no options." },
      { name: "timeoutMinutes", type: "number", desc: "Give up after this long (1 to 1440, default 60)." },
    ],
    answer: `{"id", "status": "answered" | "waiting" | "expired" | "cancelled", "answer"?}. On "waiting", call GET /ask/{id} again until it changes. On "expired" continue with a safe default and say which. "cancelled" means the reply was stopped.`,
    rules: [`At most ${L.asksPerTurn} questions per reply, and at most 2 waiting at once.`, "With options and no allowText, only one of the options is accepted as the answer.", "Only in chat: in single runs and continuous development nobody is watching live, so the call returns 409."],
    example: { path: "/ask", body: { question: "Deploy to production now?", options: ["Deploy", "Wait"], timeoutMinutes: 60 }, mcp: "doroko_ask" },
    related: ["notify", "schedules"],
  },
  {
    id: "notify", title: "Notify the person", summary: "Send a notification to the conversation, their inbox and their phone or browser.",
    use: ["A milestone or result of long work (tests pass, migration done).", "A problem that needs them (build broken, quota hit, blocked)."],
    avoid: ["Narrating each step: your reply already shows that.", "Anything secret: notices are stored in their inbox for 30 days."],
    endpoints: [{ method: "POST", path: "/notify", mcp: "doroko_notify", desc: "Send a notification" }],
    fields: [
      { name: "title", type: "string", required: true, desc: `One line (max ${L.noticeTitle} chars).` },
      { name: "body", type: "string", desc: `Details (max ${L.noticeBody} chars).` },
      { name: "level", type: '"info" | "success" | "warn" | "error"', desc: "How it is shown. Default info." },
    ],
    answer: `{"ok": true}`,
    rules: [`At most ${L.noticesPerTurn} per reply.`, "Phone/browser pop-ups only say that something arrived, never your text."],
    example: { path: "/notify", body: { title: "Tests pass", body: "All 120 tests pass on the new branch.", level: "success" }, mcp: "doroko_notify" },
    related: ["progress", "ask"],
  },
  {
    id: "progress", title: "Show progress", summary: "One progress bar under your reply, updated in place.",
    use: ["Long multi-step work where the person benefits from seeing how far along you are."],
    avoid: ["Short tasks: the bar flickers by unseen."],
    endpoints: [{ method: "POST", path: "/progress", mcp: "doroko_progress", desc: "Show, update or remove the bar" }],
    fields: [
      { name: "label", type: "string", required: true, desc: "What you are doing now (max 200 chars). Not needed with done." },
      { name: "value", type: "number", desc: "Steps done. Omit value and max for an indeterminate bar." },
      { name: "max", type: "number", desc: "Total steps." },
      { name: "done", type: "boolean", desc: "true removes the bar." },
    ],
    answer: `{"ok": true, "shown": boolean}: shown is false where there is no conversation to show it in.`,
    rules: ["One bar per reply; each call replaces the previous state.", "The bar disappears by itself when your reply ends."],
    example: { path: "/progress", body: { label: "Running tests", value: 3, max: 10 }, mcp: "doroko_progress" },
    related: ["notify"],
  },
  {
    id: "schedules", title: "Schedule a follow-up run", summary: "Book a future run of yourself, once or repeating.",
    use: ["Waiting on something slow (a deploy, CI, a review): schedule a check instead of sleeping.", "Recurring work the person asked for (a nightly check)."],
    avoid: ["Polling every few minutes for no reason.", "Scheduling what you can simply do now."],
    endpoints: [
      { method: "POST", path: "/schedules", mcp: "doroko_schedule", desc: "Create a schedule" },
      { method: "GET", path: "/schedules", mcp: "doroko_schedules", desc: "List this workspace's schedules" },
      { method: "DELETE", path: "/schedules/{id}", mcp: "doroko_schedule_cancel", desc: "Cancel one" },
    ],
    fields: [
      { name: "prompt", type: "string", required: true, desc: `What the future run should do, written so it makes sense on its own later (max ${L.prompt} chars).` },
      { name: "inMinutes", type: "number", desc: `Run this many minutes from now (1 to ${L.maxDelayMin}). Give this or "at".` },
      { name: "at", type: "string", desc: `ISO date-time, within ${L.maxDelayMin / 1440} days.` },
      { name: "every", type: "number", desc: `Repeat every N minutes (${L.minEveryMin} to ${L.maxEveryMin}). Omit for once.` },
      { name: "title", type: "string", desc: "Short label shown in the dashboard (max 80 chars)." },
      { name: "newThread", type: "boolean", desc: "Start a new conversation instead of continuing this one." },
    ],
    answer: `{"id", "at", "every", "conversation"}`,
    rules: [`At most ${L.schedulesPerTurn} schedules per reply and ${L.schedules} per device.`, `Repeats are at least ${L.minEveryMin} minutes apart.`, "A scheduled run waits while the agent is busy, and does not run while agent sessions are off or the device is read-only.", "The run continues this conversation unless newThread is true (or there is no conversation)."],
    example: { path: "/schedules", body: { prompt: "Check whether the deploy finished and report the result.", inMinutes: 30 }, mcp: "doroko_schedule" },
    related: ["notify", "ask"],
  },
  {
    id: "tools", title: "Use the person's tools", summary: "Run scripts and web requests the person defined for you.",
    use: ["Whenever a tool's description matches the task: it encodes how the person wants that done (and may hold keys you do not have)."],
    avoid: ["Re-implementing what a tool already does."],
    endpoints: [
      { method: "GET", path: "/tools", desc: "List tools with their inputs" },
      { method: "POST", path: "/tools/{name}", mcp: "{name}", desc: "Run one with a JSON object of inputs" },
    ],
    answer: `Scripts: {"ok", "output", "exit"}. Web requests: {"ok", "status", "output"}. "truncated": true when the output was cut at ${L.output / 1024} KB.`,
    rules: ["Only the declared inputs are passed; required ones must be present and have the declared type.", "Scripts run in your working folder with a time limit set by the person (60 s unless they changed it).", "Saved header values of web requests are added by Doroko; you never see them."],
    related: ["skills"],
  },
  {
    id: "skills", title: "Read the person's skills", summary: "Markdown instructions the person wrote for recurring tasks.",
    use: ["Before a task whose skill description matches it."],
    avoid: [],
    endpoints: [
      { method: "GET", path: "/skills", desc: "List skills with descriptions" },
      { method: "GET", path: "/skills/{name}", mcp: "doroko_skill", desc: "Read one (markdown)" },
    ],
    answer: "The skill's markdown.",
    rules: ["Follow a skill's instructions unless the person tells you otherwise in the conversation."],
    related: ["tools"],
  },
  {
    id: "context", title: "Where you are", summary: "Device, workspace, working folder, conversation, notes, tools and skills.",
    use: ["At the start, if you need to know which workspace or conversation you are in."],
    avoid: [],
    endpoints: [{ method: "GET", path: "/context", mcp: "doroko_context", desc: "Describe your context" }],
    answer: `{"device", "mode", "agent", "workspace": {"id", "name", "path"}, "cwd", "conversation", "canAsk", "notes", "tools", "skills"}`,
    rules: [],
    related: [],
  },
];

const byId = new Map(TOPICS.map((t) => [t.id, t]));
export const topic = (id: string) => byId.get(id);
export const skillUrl = (id: string) => `/skill/${id}`;
const available = (t: Topic, mode: DocMode) => !t.modes || t.modes.includes(mode);

/** The topic an API path belongs to, so an answer can link its skill. */
export function topicForPath(path: string): string | null {
  const m = /^\/(ask|notify|progress|schedules|tools|skills|context)(\/|$)/.exec(path);
  return m ? m[1]! : null;
}

const curl = (path: string, body?: Record<string, unknown>) => body
  ? `curl -s -H "Authorization: Bearer $DOROKO_BRIDGE_TOKEN" -H "Content-Type: application/json" -d '${JSON.stringify(body)}' "$DOROKO_BRIDGE_URL${path}"`
  : `curl -s -H "Authorization: Bearer $DOROKO_BRIDGE_TOKEN" "$DOROKO_BRIDGE_URL${path}"`;
const pwsh = (path: string, body?: Record<string, unknown>) => body
  ? `Invoke-RestMethod -Method Post -Headers @{Authorization="Bearer $env:DOROKO_BRIDGE_TOKEN"} -ContentType application/json -Body '${JSON.stringify(body)}' "$env:DOROKO_BRIDGE_URL${path}"`
  : `Invoke-RestMethod -Headers @{Authorization="Bearer $env:DOROKO_BRIDGE_TOKEN"} "$env:DOROKO_BRIDGE_URL${path}"`;

/** The root skill: short, with an index that links every topic. */
export function rootSkill(c: DocCtx): string {
  const rows = TOPICS.map((t) => {
    const ok = available(t, c.mode);
    const eps = t.endpoints.map((e) => `\`${e.method} ${e.path}\``).join(", ");
    return `| [${t.id}](${skillUrl(t.id)}) | ${ok ? t.summary : `Not available in ${c.mode} mode.`} | ${eps} | ${ok ? t.rules[0] ?? "" : ""} |`;
  });
  return `# Doroko bridge

You were started by Doroko, the app the person uses to run coding agents on their machines from a phone or browser. They may not be
watching your output. This bridge is how you reach them and use what they set up for you: a small HTTP API on this machine that works
only while your current reply runs.

## How to call it
- Base URL: env \`DOROKO_BRIDGE_URL\`. Every request needs the header \`Authorization: Bearer <DOROKO_BRIDGE_TOKEN>\`. Never print the token.
- bash: \`${curl("/context")}\`
- PowerShell: \`${pwsh("/context")}\` (in Windows PowerShell \`curl\` is not curl: use \`curl.exe\`)
- POST bodies and answers are JSON. Errors are \`{"error", "skill"}\` with a 4xx status: read the linked skill to see the rule you hit.
- Every answer has a \`Link: </skill/<topic>>; rel="describedby"\` header pointing at its skill.
- If the MCP server "doroko" is available to you, use its tools instead (same functions; names are in each skill).

## Skills (read only the one you need: GET <path>)
| topic | what | endpoints | key rule |
|---|---|---|---|
${rows.join("\n")}

Machine-readable catalog: \`GET /skill.json\`.
${c.tools.length ? `\n## The person's tools (details: GET /skill/tools/<name>)\n${c.tools.map((t) => `- [${t.name}](/skill/tools/${t.name}): ${t.description || t.kind}`).join("\n")}\n` : ""}${c.skills.length ? `\n## The person's skills (GET /skills/<name>)\n${c.skills.map((t) => `- [${t.name}](/skills/${t.name}): ${t.description || "instructions"}`).join("\n")}\n` : ""}`;
}

/** One topic's skill. */
export function topicSkill(id: string, c: DocCtx): string | null {
  const t = byId.get(id);
  if (!t) return null;
  const ok = available(t, c.mode);
  const lines = [`# ${t.title}`, "", t.summary, ""];
  if (!ok) lines.push(`**Not available in ${c.mode} mode** (only in: ${t.modes!.join(", ")}). Calls return 409.`, "");
  if (t.use.length) lines.push("## Use it for", ...t.use.map((x) => `- ${x}`), "");
  if (t.avoid.length) lines.push("## Do not use it for", ...t.avoid.map((x) => `- ${x}`), "");
  lines.push("## Endpoints", "| call | MCP tool | does |", "|---|---|---|", ...t.endpoints.map((e) => `| \`${e.method} ${e.path}\` | ${e.mcp ? `\`${e.mcp}\`` : "-"} | ${e.desc} |`), "");
  if (t.fields?.length) lines.push("## Input (JSON body; MCP arguments use the same names, or snake_case)", ...t.fields.map((f) => `- \`${f.name}\` (${f.type}${f.required ? ", required" : ""}): ${f.desc}`), "");
  lines.push("## Answer", t.answer, "");
  if (t.rules.length) lines.push("## Rules (enforced)", ...t.rules.map((r) => `- ${r}`), "");
  if (t.example) lines.push("## Example", "```bash", curl(t.example.path, t.example.body), "```", "```powershell", pwsh(t.example.path, t.example.body), "```", ...(t.example.mcp ? [`MCP: \`${t.example.mcp}\` with ${JSON.stringify(t.example.body ?? {})}`] : []), "");
  if (id === "tools") lines.push("## Tools here", ...(c.tools.length ? c.tools.map((x) => `- [${x.name}](/skill/tools/${x.name}): ${x.description || x.kind}`) : ["(none defined yet)"]), "");
  if (id === "skills") lines.push("## Skills here", ...(c.skills.length ? c.skills.map((x) => `- [${x.name}](/skills/${x.name}): ${x.description || "instructions"}`) : ["(none defined yet)"]), "");
  lines.push(`Related: ${[...t.related.map((r) => `[${r}](${skillUrl(r)})`), "[index](/skill)"].join(" · ")}`);
  return lines.join("\n") + "\n";
}

/** One tool's skill. */
export function toolSkill(t: CustomTool): string {
  const lines = [`# Tool: ${t.name}`, "", t.description || `A ${t.kind} tool defined by the person.`, "",
    `Kind: ${t.kind === "script" ? `script (runs in your working folder, time limit ${t.timeoutSec ?? 60} s)` : `web request (${t.method ?? "POST"}; saved headers are added for you)`}`, "",
    "## Call", `\`POST /tools/${t.name}\` with a JSON object of inputs (MCP: \`${t.name}\`).`, "",
    "## Inputs", ...(t.params.length ? t.params.map((p) => `- \`${p.name}\` (${p.type}${p.required ? ", required" : ""})${p.description ? `: ${p.description}` : ""}`) : ["(none: send {})"]), "",
    "## Example", "```bash", curl(`/tools/${t.name}`, Object.fromEntries(t.params.map((p) => [p.name, p.type === "number" ? 1 : p.type === "boolean" ? true : "..."]))), "```", "",
    `Rules and answer format: [tools](${skillUrl("tools")})`];
  return lines.join("\n") + "\n";
}

/** The catalog for programs. */
export function catalog(c: DocCtx) {
  return {
    auth: "Authorization: Bearer $DOROKO_BRIDGE_TOKEN",
    topics: TOPICS.map((t) => ({ id: t.id, title: t.title, summary: t.summary, available: available(t, c.mode), skill: skillUrl(t.id), endpoints: t.endpoints, rules: t.rules })),
    tools: c.tools.map((t) => ({ name: t.name, kind: t.kind, description: t.description, skill: `/skill/tools/${t.name}`, inputs: t.params })),
    skills: c.skills.map((t) => ({ name: t.name, description: t.description, url: `/skills/${t.name}` })),
  };
}

/** The short instructions added to every agent's prompt: what exists and where the skills are, nothing more. */
export function preamble(c: DocCtx): string {
  const topics = TOPICS.filter((t) => available(t, c.mode)).map((t) => `${t.id} (${t.endpoints.map((e) => `${e.method} ${e.path}`).join(", ")})`).join("; ");
  const mine = [c.tools.length ? `the person's tools: ${c.tools.map((t) => t.name).join(", ")}` : "", c.skills.length ? `the person's skills: ${c.skills.map((t) => t.name).join(", ")}` : ""].filter(Boolean).join("; ");
  return `Doroko bridge: a local HTTP API connecting you to Doroko and the person using it (they may be on their phone, not watching your output). ` +
    `Base URL in env DOROKO_BRIDGE_URL; send header "Authorization: Bearer <DOROKO_BRIDGE_TOKEN>" (bash: $DOROKO_BRIDGE_TOKEN, PowerShell: $env:DOROKO_BRIDGE_TOKEN; on Windows use curl.exe or Invoke-RestMethod). ` +
    `Available: ${topics}${mine ? `; ${mine}` : ""}. ` +
    `Before first using one, read its short skill at GET /skill/<topic> (GET /skill is the index); it has the rules the API enforces. ` +
    `If the "doroko" MCP server's tools are available to you, use them instead of HTTP. Never print the token.`;
}

/** MCP tool descriptions: the topic summary, its rules, and where its skill is. */
export function mcpDescription(topicId: string, what: string): string {
  const t = byId.get(topicId);
  return t ? `${what}${t.rules.length ? ` Rules: ${t.rules.join(" ")}` : ""} Guide: doroko_guide with topic "${t.id}".` : what;
}
