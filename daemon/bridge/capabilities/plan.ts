import { ASK_LIMITS as A, planSections } from "../../../shared/asks.ts";
import { bad, type Capability } from "../types.ts";
import { postStructured } from "./ask.ts";

/**
 * Plan sign-off: the agent shows its plan as a markdown document; the person reads it, comments on any paragraph or step, and approves it
 * or asks for changes. The comments come back to the agent as data (and in words). The card stays answerable after the reply ends: the
 * answer then starts the next message, so the agent can propose and end its reply instead of waiting.
 */
export const plan: Capability = {
  id: "plan", base: "/plan", section: "Reach the person", title: "Plan sign-off",
  summary: "Show your plan as a markdown document the person can comment on, paragraph by paragraph, then approve or send back.",
  modes: ["chat"],
  use: [
    "Before a large, risky or hard-to-undo change (a migration, a refactor across many files, deleting things, anything costly).",
    "When the person asked to see the plan first, or the request is ambiguous enough that a wrong plan wastes a lot of work.",
  ],
  avoid: ["Small or routine changes: just do them.", "A single yes/no: use ask.", "Showing finished work: use review."],
  rules: [
    `The plan is markdown, at most ${A.plan} characters: a short goal, then numbered steps (each its own list item, so it can be commented on), then risks and what you will not do.`,
    "Each top-level paragraph, heading, list item, code block or table can get its own comments; a comment comes back with a short quote of what it is on.",
    "\"approve\" means go ahead (still read the comments); \"changes\" means revise before starting: propose again if the plan changes a lot.",
    "Waiting: plan.propose waits up to ~100 s, ask.wait keeps waiting. Or end your reply saying you are waiting for sign-off: the answer arrives as the next message.",
    "Counts toward the per-reply limit on questions.",
  ],
  related: ["ask", "review", "checkpoint"],
  example: { action: "plan.propose", input: { title: "Move auth to the new session store", markdown: "**Goal:** ...\n\n1. Add the store\n2. Migrate reads\n3. Remove the old table\n\n**Risks:** ..." } },
  actions: [{
    name: "propose", method: "POST", path: "",
    summary: "Show a plan for sign-off and wait (up to ~100 s) for approval, comments or a request for changes.",
    input: [
      { name: "title", type: "string", required: true, max: A.title, desc: "What the plan is for." },
      { name: "markdown", type: "text", required: true, max: A.plan, desc: "The plan, in markdown." },
      { name: "timeoutMinutes", type: "integer", min: 1, maxValue: 7 * 24 * 60, desc: "Stop waiting after this long (default 1 day)." },
      { name: "wait", type: "integer", min: 0, maxValue: 100, in: "query", desc: "Seconds to wait for the answer in this call (default 90)." },
    ],
    answer: `{"id", "status", "answer"?: {"decision": "approve" | "changes", "note"?, "comments": [{"block"?, "quote"?, "text"}]}, "summary"?}. "waiting": call ask.wait with the id.`,
    async run(s, i) {
      if (!planSections(i.markdown).length) throw bad("the plan is empty");
      return postStructured(s, { question: i.title, extra: { kind: "plan", title: i.title, markdown: i.markdown }, minutes: i.timeoutMinutes, wait: i.wait, notice: `A plan to sign off: ${i.title}` });
    },
  }],
};
