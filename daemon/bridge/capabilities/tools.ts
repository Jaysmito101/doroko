import { BRIDGE_LIMITS as L, type CustomTool } from "../../../shared/bridge.ts";
import * as store from "../toolstore.ts";
import { bad, type Capability, type Child, type Field } from "../types.ts";

const fieldsOf = (t: CustomTool): Field[] => t.params.map((p) => ({ name: p.name, type: p.type, required: p.required, desc: p.description || p.name }));
export const groupOf = (t: CustomTool) => t.group ?? "general";

function asChild(t: CustomTool): Child {
  return {
    name: t.name, group: groupOf(t), summary: t.description || `${t.kind} tool`, pinned: t.pinned === true, input: fieldsOf(t),
    doc: () => [
      `# Tool: ${t.name}`, "", t.description || `A ${t.kind} tool the person defined.`, "",
      `Group: ${groupOf(t)}. Kind: ${t.kind === "script" ? `script (runs in your working folder, time limit ${t.timeoutSec ?? 60} s)` : `web request (${t.method ?? "POST"}; saved headers are added for you)`}.`, "",
      "## Call", `\`POST /tools/${t.name}\` with a JSON object of inputs; MCP: \`doroko_call\` with action \`tools/${t.name}\`${t.pinned ? ` (or its own tool \`${t.name}\`)` : ""}.`, "",
      "## Inputs", ...(t.params.length ? t.params.map((p) => `- \`${p.name}\` (${p.type}${p.required ? ", required" : ""})${p.description ? `: ${p.description}` : ""}`) : ["(none: send {})"]), "",
      `Answer and rules: [tools](/skill/tools)`,
    ].join("\n") + "\n",
    async run(s, input) {
      let r;
      try { r = await store.run(t, input, s.cwd, s.env); } catch (e) { throw bad((e as Error).message); }
      s.logger?.info(`bridge: tool ${t.name} (${t.kind}) ${r.ok ? "ok" : "failed"}${r.exit !== undefined ? `, exit ${r.exit}` : r.status ? `, HTTP ${r.status}` : ""}`);
      return r;
    },
  };
}

export const tools: Capability = {
  id: "tools", base: "/tools", section: "The person's setup", title: "Use the person's tools",
  summary: "Scripts and web requests the person defined, listed by group.",
  use: ["Whenever a tool's description matches the task: it encodes how the person wants that done (and may hold keys you do not have)."],
  avoid: ["Re-implementing what a tool already does."],
  rules: [
    "Only the declared inputs are passed; required ones must be present with the declared type.",
    "Scripts run in your working folder within the time limit the person set (60 s unless changed).",
    "Saved header values of web requests are added by Doroko; you never see them.",
    `Output is cut at ${L.output / 1024} KB ("truncated": true).`,
  ],
  related: ["skills"],
  actions: [{
    name: "list", method: "GET", path: "",
    summary: "List tools (all, or one group) with their inputs.",
    input: [{ name: "group", type: "string", max: 24, in: "query", desc: "Only this group." }],
    answer: `[{"name", "group", "kind", "description", "inputs"}]`,
    run: (s, i) => store.list(s.ws).filter((t) => t.kind !== "skill" && (!i.group || groupOf(t) === i.group))
      .map((t) => ({ name: t.name, group: groupOf(t), kind: t.kind, description: t.description, inputs: t.params })),
  }],
  children: { noun: "tool", method: "POST", list: (s) => store.list(s.ws).filter((t) => t.kind !== "skill").map(asChild) },
};
