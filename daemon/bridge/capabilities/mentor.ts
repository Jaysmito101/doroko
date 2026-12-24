import type { Capability, Field } from "../types.ts";

export const assessmentFields: Field[] = [
  { name: "result", type: "enum", values: ["coach", "ask", "retry", "practice", "pass", "review", "recall"], required: true, desc: "Coach alongside work, pose a question, probe a gap, assign application, accept it, retest past learning or verify recall." },
  { name: "topic", type: "string", max: 100, required: true, desc: "Reuse the exact topic across threads to continue it." },
  { name: "work", type: "string", max: 140, desc: "Concrete task or project. Use the same label for related topics." },
  { name: "question", type: "string", max: 400, desc: "One exercise or question for ask, retry, practice or review." },
  { name: "feedback", type: "string", max: 320, required: true, desc: "Specific guidance or reasons for this assessment and a next step." },
  { name: "rating", type: "integer", min: 1, maxValue: 5, desc: "Only for checks. 1 misconception, 2 partial, 3 sound reasoning, 4 independent application, 5 transfer to a new situation." },
  { name: "evidence", type: "text", max: 300, desc: "For every rating quote fresh reasoning verbatim from this learner message." },
  { name: "insight", type: "string", max: 200, desc: "Optional evidence-backed learning pattern or specific misconception to remember. No personality guesses." },
];

export const mentor: Capability = {
  id: "mentor", base: "/mentor", section: "Reach the person", title: "Mentor Mode", modes: ["chat"],
  summary: "Coach across related work and topics using this conversation's shared learner profile.",
  use: ["Work together, connect earlier ideas, check reasoning and review independent attempts."],
  avoid: ["Routine logistics, automated messages and status requests."],
  rules: [
    "Use coach freely without a quiz. It preserves pending checks. Ask before practice, then pass only on a separate independent application.",
    "Review a demonstrated topic with a new scenario. Use recall for success or retry for a gap.",
    "Up to three distinct topics per reply, with separate quotes. Rate only direct learner work. Never give credit for a forwarded answer.",
  ],
  related: ["code", "visual"],
  example: { action: "mentor.record", input: { result: "coach", topic: "Cache invalidation", work: "Chat rename", feedback: "Trace the cache key at both the reader and the writer." } },
  actions: [
    { name: "status", method: "GET", path: "", summary: "Read the profile, open work, evidence and review history across Mentor Mode threads.", run: s => s.hooks.mentor!.status() },
    { name: "record", method: "POST", path: "/record", summary: "Record coaching or one check per topic for this reply.", input: assessmentFields, run: (s, i) => s.hooks.mentor!.record(i) },
  ],
};
