import type { Capability, Field } from "../types.ts";

export const assessmentFields: Field[] = [
  { name: "result", type: "enum", values: ["observe", "forget", "log", "brief", "built", "coach", "ask", "stop", "park", "retry", "practice", "pass", "review", "recall"], required: true, desc: "observe something about the learner, forget an observation they dispute, log work done, brief work you offer to do, close it once built or dropped, coach without a check, ask, stop before serious harm, park a question, probe a gap, assign application, accept it, retest past learning or verify recall." },
  { name: "topic", type: "string", max: 100, required: true, desc: "Reuse the exact topic across threads to continue it. For observe a short name for the trait: reuse it whenever you see it again." },
  { name: "aspect", type: "enum", values: ["personality", "work", "understanding", "pattern"], desc: "Required for observe. personality: temperament and communication at work. work: how they plan, build, debug, decide. understanding: how they learn and where it breaks. pattern: something that keeps happening." },
  { name: "work", type: "string", max: 140, desc: "Concrete task or project. Use the same label for related topics." },
  { name: "question", type: "string", max: 400, desc: "One exercise or question for ask, stop, retry, practice or review." },
  { name: "feedback", type: "string", max: 320, required: true, desc: "What you observed, what they did, your plan and who does which part (brief), what changed (built), or the reason for this assessment and a next step." },
  { name: "rating", type: "integer", min: 1, maxValue: 5, desc: "Only for checks. 1 misconception, 2 partial, 3 sound reasoning, 4 independent application, 5 transfer to a new situation." },
  { name: "evidence", type: "text", max: 300, desc: "For every rating quote fresh reasoning verbatim from this learner message. For brief quote what they want from any of their messages in this thread." },
  { name: "done", type: "string", max: 300, desc: "Only for brief. The observable result that shows the work is right." },
  { name: "insight", type: "string", max: 200, desc: "Optional evidence-backed learning pattern or specific misconception to remember. Use observe for traits." },
];

export const mentor: Capability = {
  id: "mentor", base: "/mentor", section: "Reach the person", title: "Mentor Mode", modes: ["chat"],
  summary: "Coach across related work and topics using this conversation's shared learner profile.",
  use: ["Work together, connect earlier ideas, check reasoning and review independent attempts."],
  avoid: ["Routine logistics, automated messages and status requests."],
  rules: [
    "Most replies need no question. Observe and log silently in every substantive reply, coach to guide, and stop only when continuing on a wrong belief would cause real damage.",
    "At most one question per reply. A new one replaces the thread's previous question, and unanswered ones close by themselves. Park one the learner skips.",
    "To do work yourself, record a brief that quotes what the learner wants. You can change files only after they approve it. Record built when it ends.",
    "Ask before practice, then pass only on a separate independent application.",
    "Review a demonstrated topic with a new scenario. Use recall for success or retry for a gap.",
    "Up to three distinct topics per reply, with separate quotes. Rate only direct learner work. Never give credit for a forwarded answer.",
  ],
  related: ["conversations", "code", "visual"],
  example: { action: "mentor.record", input: { result: "coach", topic: "Cache invalidation", work: "Chat rename", feedback: "Trace the cache key at both the reader and the writer." } },
  actions: [
    { name: "status", method: "GET", path: "", summary: "Read the profile, open work, evidence and review history across Mentor Mode threads.", run: s => s.hooks.mentor!.status() },
    { name: "record", method: "POST", path: "/record", summary: "Record coaching or one check per topic for this reply.", input: assessmentFields, run: (s, i) => s.hooks.mentor!.record(i) },
  ],
};
