import { bad, type Capability } from "../types.ts";

export const progress: Capability = {
  id: "progress", base: "/progress", section: "Reach the person", title: "Show progress",
  summary: "One progress bar under your reply, updated in place.",
  use: ["Long multi-step work where seeing how far along you are helps."],
  avoid: ["Short tasks: the bar would flicker by unseen."],
  rules: ["One bar per reply; each call replaces the previous state.", "It disappears by itself when your reply ends."],
  related: ["notify"],
  example: { action: "progress.set", input: { label: "Running tests", value: 3, max: 10 } },
  actions: [{
    name: "set", method: "POST", path: "",
    summary: "Show, update or remove the bar.",
    input: [
      { name: "label", type: "string", max: 200, desc: "What you are doing now (required unless done)." },
      { name: "value", type: "number", min: 0, maxValue: 1e9, desc: "Steps done; omit value and max for an indeterminate bar." },
      { name: "max", type: "number", min: 0, maxValue: 1e9, desc: "Total steps." },
      { name: "done", type: "boolean", desc: "true removes the bar." },
    ],
    answer: `{"ok": true, "shown": boolean}: shown is false where there is no conversation to show it in.`,
    run(s, i) {
      const done = i.done === true;
      if (!done && !i.label) throw bad(`"label" is required`);
      s.hooks.progress?.({ label: i.label ?? "", ...(i.value !== undefined ? { value: i.value } : {}), ...(i.max !== undefined ? { max: i.max } : {}), done });
      return { ok: true, shown: !!s.hooks.progress };
    },
  }],
};
