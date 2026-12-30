import { shownUsage } from "../../agentusage.ts";
import { ApiError, type Capability } from "../types.ts";

/**
 * The agent's own use: how big its context is (what every next model call re-reads), tokens and cost of this reply and the conversation,
 * and its plan's limits where the agent's CLI reports them. So it can keep its work lean on its own (read less, summarise, suggest compacting).
 */
const CONTEXT_WARN = 150_000;
const USAGE_TIMEOUT_MS = 8000;

export const usage: Capability = {
  id: "usage", base: "/usage", section: "Devices and setup", title: "Your own usage",
  summary: "Your context size, the tokens and cost of this reply and the conversation so far, and your plan's usage limits.",
  use: ["Before a big read or a long loop, to see how much room is left.", "In long tasks, now and then, to decide whether to work leaner or suggest compacting."],
  avoid: ["Calling it after every step: the numbers move slowly."],
  rules: [
    "Numbers are what your CLI reported; some agents report fewer (missing ones are left out). Cost is an estimate in USD.",
    `Past about ${CONTEXT_WARN / 1000}k tokens of context every message gets slow and expensive: read files in parts, avoid dumping large outputs, and suggest the person compacts the conversation (they can do it from the conversation's menu).`,
    "Limits (\"windows\") come from your agent's CLI when it reports them (for example a 5-hour and a weekly window); the device reads them every few minutes, and tells you by itself each time another step is used up. Ask with limits: true to see them now.",
  ],
  related: ["context"],
  actions: [{
    name: "self", method: "GET", path: "",
    summary: "Your context, tokens and cost so far, and optionally your plan's limits.",
    input: [{ name: "limits", type: "boolean", in: "query", desc: "Also your plan's usage windows, as last read on this device." }],
    answer: `{"agent", "model", "context", "contextWarnAt", "replies", "thisReply": {"input", "output", "cached"?, "cost"?, "seconds"}, "conversation": {...}, "limits"?: [{"label", "usedPercent", "resetsAt"?}], "advice"?}`,
    async run(s, i) {
      const u = s.hooks.usage?.();
      if (!u) throw new ApiError(409, "usage is only tracked for chat conversations");
      const out: Record<string, unknown> = { agent: s.agent, ...(s.model ? { model: s.model } : {}), ...u, contextWarnAt: CONTEXT_WARN };
      if (i.limits) {
        try {
          const r = await Promise.race([shownUsage(s.agent), new Promise<null>((res) => setTimeout(() => res(null), USAGE_TIMEOUT_MS))]);
          const mine = r?.[0];
          if (mine && mine.windows.length) out.limits = mine.windows.map((w) => ({ label: w.label, usedPercent: w.usedPercent, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) }));
          else out.limits = mine?.summary ? { note: mine.summary } : { note: r ? "your CLI does not report limits" : "your CLI did not answer in time" };
        } catch { out.limits = { note: "could not read your limits" }; }
      }
      const advice: string[] = [];
      if ((u.context ?? 0) >= CONTEXT_WARN) advice.push("Your context is large: work leaner and suggest the person compacts the conversation.");
      else if ((u.context ?? 0) >= CONTEXT_WARN * 0.7) advice.push("Your context is getting large: prefer targeted reads and short outputs.");
      const high = Array.isArray(out.limits) ? (out.limits as { label: string; usedPercent: number }[]).filter((w) => w.usedPercent >= 85) : [];
      if (high.length) advice.push(`Near a usage limit (${high.map((w) => `${w.label} ${Math.round(w.usedPercent)}%`).join(", ")}): finish the essential part first and tell the person.`);
      if (advice.length) out.advice = advice.join(" ");
      return out;
    },
  }],
};
