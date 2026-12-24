import type { Capability, Field } from "../types.ts";

export const assessmentFields: Field[] = [
  { name: "result", type: "enum", values: ["ask", "retry", "practice", "pass"], required: true, desc: "Open a topic, probe a gap, assign independent work, or accept that work." },
  { name: "topic", type: "string", max: 100, desc: "One concrete concept. Required only for ask." },
  { name: "question", type: "string", max: 400, desc: "One specific question or exercise, required unless passing." },
  { name: "feedback", type: "string", max: 320, required: true, desc: "The reasoning or skill being checked and what is still missing or demonstrated." },
  { name: "evidence", type: "text", max: 300, desc: "For practice and pass, quote the reasoning verbatim from the current user message." },
];

export const mentor: Capability = {
  id: "mentor", base: "/mentor", section: "Reach the person", title: "Mentor Mode", modes: ["chat"],
  summary: "Track one learner's demonstrated understanding in this thread.",
  use: ["Teach a concept, check reasoning and review an independent attempt."],
  avoid: ["Routine logistics, automated messages and status requests."],
  rules: [
    "One assessment per successful reply. Ask before practice. Pass only after a separate application by the learner.",
    "Retry keeps the current topic and stage. Another agent, a queued message or an acknowledgement cannot earn credit.",
  ],
  related: ["code", "visual"],
  example: { action: "mentor.record", input: { result: "ask", topic: "Cache invalidation", question: "Which entry goes stale after a rename, and why?", feedback: "Trace the key used by the reader." } },
  actions: [
    { name: "status", method: "GET", path: "", summary: "Read the current question, gaps and demonstrated topics.", run: s => s.hooks.mentor!.status() },
    { name: "record", method: "POST", path: "/record", summary: "Record one check for this reply.", input: assessmentFields, run: (s, i) => s.hooks.mentor!.record(i) },
  ],
};
