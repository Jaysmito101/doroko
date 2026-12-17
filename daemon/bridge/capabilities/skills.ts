import * as store from "../toolstore.ts";
import type { Capability } from "../types.ts";
import { groupOf } from "./tools.ts";

export const skills: Capability = {
  id: "skills", base: "/skills", section: "The person's setup", title: "Read the person's skills",
  summary: "Markdown instructions the person wrote for recurring tasks, listed by group.",
  use: ["Before a task whose skill description matches it."],
  avoid: [],
  rules: ["Follow a skill unless the person says otherwise in the conversation."],
  related: ["tools"],
  actions: [{
    name: "list", method: "GET", path: "",
    summary: "List skills (all, or one group).",
    input: [{ name: "group", type: "string", max: 24, in: "query", desc: "Only this group." }],
    answer: `[{"name", "group", "description"}]`,
    run: (s, i) => store.list(s.ws).filter((t) => t.kind === "skill" && (!i.group || groupOf(t) === i.group)).map((t) => ({ name: t.name, group: groupOf(t), description: t.description })),
  }],
  children: {
    noun: "skill", method: "GET", markdown: true,
    list: (s) => store.list(s.ws).filter((t) => t.kind === "skill").map((t) => ({
      name: t.name, group: groupOf(t), summary: t.description || "instructions", pinned: t.pinned === true, input: [],
      doc: () => t.content ?? "", run: () => t.content ?? "",
    })),
  },
};
