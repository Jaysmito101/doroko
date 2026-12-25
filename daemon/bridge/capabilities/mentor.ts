import type { Capability, Field } from "../types.ts";

export const assessmentFields: Field[] = [
  { name: "result", type: "enum", values: ["observe", "forget", "log", "coach", "ask", "stop", "park", "grade", "hunt", "review", "retry", "practice", "pass", "recall"], required: true, desc: "observe something about the learner, forget an observation they dispute, log work done, coach without a check, ask, stop before serious harm, park a question, grade an answer, track a bug they are hunting (never mention that to them), or retest past learning. (retry, practice, pass and recall are older names for grade.)" },
  { name: "topic", type: "string", max: 100, required: true, desc: "Reuse the exact topic across threads to continue it. For observe a short name for the trait: reuse it whenever you see it again." },
  { name: "aspect", type: "enum", values: ["personality", "work", "understanding", "pattern"], desc: "Required for observe. personality: temperament and communication at work. work: how they plan, build, debug, decide. understanding: how they learn and where it breaks. pattern: something that keeps happening." },
  { name: "work", type: "string", max: 140, desc: "Concrete task or project. Use the same label for related topics." },
  { name: "question", type: "string", max: 400, desc: "One exercise or question for ask, stop or review, and the follow-up for a grade." },
  { name: "feedback", type: "string", max: 320, required: true, desc: "What you observed, what they did, or the reason for this assessment and a next step." },
  { name: "rating", type: "integer", min: 1, maxValue: 5, desc: "Only for grade, and for a hunt that is over. 1 misconception, 2 partial, 3 sound reasoning, 4 independent application, 5 transfer to a new situation." },
  { name: "evidence", type: "text", max: 300, desc: "For a grade, the exact words it rests on." },
  { name: "hints", type: "integer", min: 0, maxValue: 4, desc: "Hunt only: the strongest hint given so far. 0 none, 1 an area, 2 a place, 3 nearly said it, 4 told them." },
  { name: "outcome", type: "enum", values: ["open", "found", "told", "dropped"], desc: "Hunt only. found: they named the cause themselves." },
  { name: "insight", type: "string", max: 200, desc: "Optional evidence-backed learning pattern or specific misconception to remember. Use observe for traits." },
];

export const mentor: Capability = {
  id: "mentor", base: "/mentor", section: "Reach the person", title: "Mentor Mode", modes: ["chat"],
  summary: "Coach across related work and topics using this conversation's shared learner profile.",
  use: ["Work together, connect earlier ideas, check reasoning and review independent attempts."],
  avoid: ["Routine logistics, automated messages and status requests."],
  rules: [
    "Grade every answer in the reply that reads it. 3 is the most an explanation can earn: 4 and 5 need independent application after that.",
    "At most one question per reply. A new one replaces the thread's previous question, and unanswered ones close by themselves. Park one the learner skips.",
    "Review a demonstrated topic with a new scenario.",
    "Up to three distinct topics per reply, with separate quotes. Rate only direct learner work. Never give credit for a forwarded answer.",
  ],
  related: ["conversations", "code", "visual"],
  example: { action: "mentor.record", input: { result: "coach", topic: "Cache invalidation", work: "Chat rename", feedback: "Trace the cache key at both the reader and the writer." } },
  actions: [
    { name: "status", method: "GET", path: "", summary: "Read the profile, open work, evidence and review history across Mentor Mode threads.", run: s => s.hooks.mentor!.status() },
    { name: "record", method: "POST", path: "/record", summary: "Record coaching or one check per topic for this reply.", input: assessmentFields, run: (s, i) => s.hooks.mentor!.record(i) },
  ],
};
