import type { MentorCheck, MentorState, MentorTopic } from "../shared/agentchat.ts";
import { assessmentFields } from "./bridge/capabilities/mentor.ts";
import { parseInput } from "./bridge/input.ts";
import { bad } from "./bridge/types.ts";

export const startMentor = (): MentorState => ({ profile: { goal: "", preferences: "", reflection: "" }, topics: [], checks: [] });
const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
const key = (s: string) => normalize(s).toLowerCase();
export const findTopic = (state: MentorState, name: string) => state.topics.find(t => key(t.topic) === key(name));
const MAX_CHECKS = 80;
const MAX_TOPICS = 100;

const ratings = { retry: [1, 2], practice: [3], pass: [4, 5], recall: [3, 4, 5] };
const validRating = (result: string, rating: number): result is MentorCheck["result"] =>
  Object.hasOwn(ratings, result) && ratings[result as MentorCheck["result"]].includes(rating);
const clean = (s: unknown, max: number) => typeof s === "string" ? s.trim().slice(0, max) : "";
const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
function readCheck(c: Partial<MentorCheck> | undefined): MentorCheck | undefined {
  const topic = clean(c?.topic, 100), feedback = clean(c?.feedback, 320), evidence = clean(c?.evidence, 300);
  const result = clean(c?.result, 12), rating = count(c?.rating);
  if (topic && feedback && evidence && validRating(result, rating)) {
    return { topic, feedback, evidence, at: count(c?.at), result, rating, insight: clean(c?.insight, 200) };
  }
}

/** Handovers copy the conversation profile, never live references to the original threads. */
export function importMentor(raw: unknown, thread: string): MentorState {
  const state = startMentor();
  if (!raw || typeof raw !== "object") return state;
  const v = raw as Partial<MentorState & MentorTopic> & { learned?: { topic: string; feedback: string }[] };
  if (!Array.isArray(v.topics)) {
    // Protocol 30 kept just one open question and a list of passes. Don't invent ratings for those.
    const learned = Array.isArray(v.learned) ? v.learned.slice(-24).reverse() : [];
    for (const item of learned) {
      const topic = clean(item?.topic, 100), feedback = clean(item?.feedback, 320);
      if (!topic || !feedback || findTopic(state, topic)) continue;
      state.topics.push({ topic, feedback, thread, work: "", phase: "complete", at: 0, attempts: 0, question: "", demonstrated: { at: 0, feedback } });
    }
    const topic = clean(v.topic, 100), question = clean(v.question, 400);
    if (topic && question && (v.phase === "explain" || v.phase === "practice")) {
      const prior = findTopic(state, topic);
      state.topics = state.topics.filter(t => t !== prior);
      state.topics.unshift({ topic, question, thread, work: "", phase: v.phase, at: 0, attempts: count(v.attempts),
        feedback: clean(v.feedback, 320), demonstrated: prior?.demonstrated });
    }
    return state;
  }
  state.profile = { goal: clean(v.profile?.goal, 500), preferences: clean(v.profile?.preferences, 500), reflection: clean(v.profile?.reflection, 500) };
  for (const t of v.topics.slice(0, MAX_TOPICS)) {
    const topic = clean(t?.topic, 100), question = clean(t?.question, 400);
    if (!topic || findTopic(state, topic)) continue;
    const feedback = clean(t.demonstrated?.feedback, 320);
    const demonstrated = feedback ? { feedback, at: count(t.demonstrated?.at) } : undefined;
    const phase = t.phase === "complete" && demonstrated ? "complete" :
      question && (t.phase === "practice" || t.phase === "explain" || (t.phase === "review" && demonstrated)) ? t.phase : "explore";
    const last = readCheck(t.last);
    state.topics.push({ topic, phase, thread, demonstrated, question: phase === "complete" ? "" : question,
      feedback: clean(t.feedback, 320), work: clean(t.work, 140), attempts: count(t.attempts), at: count(t.at),
      last: last?.topic === topic ? last : undefined });
  }
  if (Array.isArray(v.checks)) for (const value of v.checks.slice(0, MAX_CHECKS)) {
    const check = readCheck(value);
    if (check && findTopic(state, check.topic)) state.checks.push(check);
  }
  return state;
}

/** Merge pre-profile side threads. Keep any outstanding exercise, even if another branch passed. */
export function mergeLegacy(state: MentorState, other: MentorState) {
  for (const t of other.topics) {
    const old = findTopic(state, t.topic);
    if (!old) state.topics.push(t);
    else if (old.phase === "complete" && t.phase !== "complete") Object.assign(old, t, { demonstrated: t.demonstrated ?? old.demonstrated });
    else old.demonstrated ??= t.demonstrated;
  }
}

export function assess(state: MentorState, input: Record<string, unknown>, thread: string, answer: string, previous: string[]): MentorTopic {
  const { result, topic, work, feedback, question, evidence, rating, insight } = parseInput(assessmentFields, input);
  const old = findTopic(state, topic);
  if (!old && state.topics.length >= MAX_TOPICS) throw bad("This profile is full. Continue an existing topic.");
  const t: MentorTopic = { topic: old?.topic ?? topic, attempts: 0, phase: "explore", question: "", ...old,
    thread, at: Date.now(), feedback, work: work ?? old?.work ?? "" };
  if (["ask", "retry", "practice", "review"].includes(result) && !question) throw bad("Give one specific question or exercise.");
  if (result === "coach" || result === "ask" || result === "review") {
    if (rating || evidence || insight) throw bad("Coaching and questions carry no rating. Assess a direct answer first.");
    if (result === "coach") return t;
    if (result === "review" && old?.phase !== "complete") throw bad("Review only a demonstrated topic with no pending check.");
    if (result === "ask" && (t.phase === "complete" || t.phase === "review")) throw bad("Use review to retest a demonstrated topic.");
    return { ...t, question, phase: result === "review" ? "review" : t.phase === "practice" ? "practice" : "explain" };
  }
  if (!validRating(result, rating)) throw bad("Rate retry 1–2, practice 3, pass 4–5 or recall 3–5.");
  if (t.phase === "explore" || t.phase === "complete") throw bad("Ask a question or start a review first.");
  if ((result === "practice" && t.phase !== "explain") || (result === "pass" && t.phase !== "practice") ||
      (result === "recall" && t.phase !== "review")) throw bad("Check explanation, application and later recall in separate replies.");
  const quote = key(evidence ?? "");
  if (quote.replace(/[^\p{L}\p{N}]/gu, "").length < 12 || !normalize(answer).includes(normalize(evidence)) ||
      previous.some(p => key(p).includes(quote)) || state.checks.some(c => key(c.evidence).includes(quote))) {
    throw bad("Quote fresh reasoning from the current learner message. Use coach for an unscored hint.");
  }
  t.attempts++;
  t.last = { topic: t.topic, at: t.at, evidence, feedback, rating, result, insight };
  if (result === "retry") return { ...t, question, phase: t.phase === "review" ? "explain" : t.phase };
  if (result === "practice") return { ...t, question, phase: "practice" };
  return { ...t, phase: "complete", question: "", demonstrated: result === "pass" ? { at: t.at, feedback } : t.demonstrated };
}

/** Only replace topics staged by this reply. Unrelated simultaneous work and learner edits survive. */
export function applyTopics(current: MentorState, updates: MentorTopic[]): MentorState {
  const names = new Set(updates.map(t => key(t.topic)));
  const checks = updates.flatMap(t => t.last && t.last !== findTopic(current, t.topic)?.last ? [t.last] : []);
  return { profile: current.profile, topics: [...updates, ...current.topics.filter(t => !names.has(key(t.topic)))],
    checks: [...checks, ...current.checks].slice(0, MAX_CHECKS) };
}
