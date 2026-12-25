import { allTopics, allTraits } from "../shared/learner.ts";
import type { MentorCheck, MentorHunt, MentorNote, MentorState, MentorTopic, MentorTrait } from "../shared/agentchat.ts";
import { assessmentFields } from "./bridge/capabilities/mentor.ts";
import { parseInput } from "./bridge/input.ts";
import { bad } from "./bridge/types.ts";

export const startMentor = (): MentorState => ({ profile: { goal: "", preferences: "", reflection: "" }, topics: [], checks: [] });
const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
const key = (s: string) => normalize(s).toLowerCase();
export const findTopic = (state: MentorState, name: string) => state.topics.find(t => key(t.topic) === key(name));
const MAX_CHECKS = 300;
const MAX_TOPICS = 100;
const MAX_NOTES = 1000;
const MAX_TRAITS = 60;
const MAX_HUNTS = 200;
/** A bug nobody has touched for this long was left alone. */
const HUNT_MS = 7 * 86_400_000;
const aspects = ["personality", "work", "understanding", "pattern"] as const;
/** An ordinary question closes after two days, or once this many messages in its thread have passed it by. */
const QUESTION_MS = 2 * 86_400_000;
const QUESTION_IDLE = 3;

type OpenPhase = "explain" | "practice" | "review";
const openPhase = (p: unknown): p is OpenPhase => p === "explain" || p === "practice" || p === "review";
export const isOpen = (t: MentorTopic) => openPhase(t.phase);
export const askedAt = (t: MentorTopic) => t.asked ?? t.at;
export const addNotes = (state: MentorState, notes: MentorNote[]) => { state.notes = [...notes, ...(state.notes ?? [])].slice(0, MAX_NOTES); };

/** Topics are changed in place: another thread's running reply compares them by identity. */
function closeQuestion(state: MentorState, t: MentorTopic, reason: NonNullable<MentorNote["reason"]>, now: number) {
  if (!openPhase(t.phase)) return;
  addNotes(state, [{ kind: "question", topic: t.topic, work: t.work, text: t.question, at: now, reason }]);
  Object.assign(t, { closed: { question: t.question, phase: t.phase, at: now }, question: "", hold: undefined, idle: 0,
    phase: t.phase === "review" && t.demonstrated ? "complete" : "explore" });
}
/** One bug, over several replies. It starts and grows with each record, and ends once. */
export function readHunt(state: MentorState, input: Record<string, unknown>, thread: string): MentorHunt {
  const { topic, work, feedback, hints, outcome = "open", rating, question, evidence } = parseInput(assessmentFields, input);
  if (question || evidence) throw bad("A hunt takes topic, work, feedback, hints, outcome and, once it is over, rating.");
  const old = state.hunts?.find(h => h.outcome === "open" && key(h.topic) === key(topic));
  const at = Date.now(), given = Math.max(old?.hints ?? 0, outcome === "told" ? 4 : hints ?? 0);
  const over = outcome === "found" || outcome === "told";
  if (over && !rating) throw bad("Rate how they investigated, 1 to 5, when a hunt ends.");
  const how = outcome === "found" && given === 4 ? "told" : outcome; // what was told was not found
  return { topic: old?.topic ?? topic, work: work ?? old?.work ?? "", thread, first: old?.first ?? Math.max(at, ...(state.hunts ?? []).map(h => h.first + 1)), at, steps: (old?.steps ?? 0) + 1, hints: given, outcome: how,
    feedback, ...(over ? { rating: how === "told" ? Math.min(rating!, 2) : rating } : {}) };
}
export function addHunts(state: MentorState, hunts: MentorHunt[]) {
  const same = (a: MentorHunt, b: MentorHunt) => a.first === b.first && key(a.topic) === key(b.topic);
  state.hunts = [...hunts, ...(state.hunts ?? []).filter(h => !hunts.some(n => same(n, h)))].slice(0, MAX_HUNTS);
}

/** Seen again: stronger and reworded. The weakest and oldest make room when it is full. */
export function addTraits(state: MentorState, seen: MentorTrait[], forget: string[] = []) {
  const all = new Map((state.traits ?? []).map(t => [key(t.name), t]));
  for (const name of forget) all.delete(key(name));
  for (const t of seen) {
    const old = all.get(key(t.name));
    all.set(key(t.name), old ? { ...t, name: old.name, seen: old.seen + 1, first: old.first, evidence: t.evidence ?? old.evidence } : t);
  }
  state.traits = [...all.values()].sort((a, b) => b.seen - a.seen || b.at - a.at).slice(0, MAX_TRAITS);
}
export function readTrait(input: Record<string, unknown>, said: string): MentorTrait {
  const { topic, aspect, feedback, evidence } = parseInput(assessmentFields, input);
  if (!aspect) throw bad("Say which aspect this is: personality, work, understanding or pattern.");
  if (evidence && !normalize(said).includes(normalize(evidence))) throw bad("Quote the current learner message exactly, or leave evidence out.");
  const at = Date.now();
  return { name: topic, aspect, text: feedback, seen: 1, first: at, at, ...(evidence ? { evidence } : {}) };
}

/** One picture of the learner from several conversations. Forks copy a record, so the same origin is counted once. */
export function mergeProfiles(states: MentorState[]) {
  const uniq = (k: "goal" | "preferences" | "reflection") => [...new Set(states.map(s => s.profile[k]).filter(Boolean))];
  return {
    goals: uniq("goal"), preferences: uniq("preferences"), reflections: uniq("reflection"),
    traits: allTraits(states),
    topics: allTopics(states.map(s => ({ ...s, topics: s.topics.filter(t => t.last || t.demonstrated) }))),
    work: states.flatMap(s => s.notes ?? []).filter(n => n.kind === "work").sort((a, b) => b.at - a.at),
  };
}

/** Close questions the conversation has left behind: at most one ordinary question stays open per thread. */
export function sweep(state: MentorState, now = Date.now()): boolean {
  const seen = new Set<string>();
  let changed = false;
  for (const t of state.topics.filter(t => isOpen(t) && !t.hold).sort((a, b) => askedAt(b) - askedAt(a))) {
    const reason = now - askedAt(t) >= QUESTION_MS ? "timed out" : seen.has(t.thread) || (t.idle ?? 0) >= QUESTION_IDLE ? "moved on" : undefined;
    if (reason) { closeQuestion(state, t, reason, now); changed = true; } else seen.add(t.thread);
  }
  if (state.hunts?.some(h => h.outcome === "open" && now - h.at >= HUNT_MS)) {
    state.hunts = state.hunts.map(h => h.outcome === "open" && now - h.at >= HUNT_MS ? { ...h, outcome: "dropped" } : h);
    changed = true;
  }
  return changed;
}
/** Putting a thread away also puts its ordinary questions away. */
export function closeThreads(state: MentorState, threads: Set<string>, now = Date.now()): boolean {
  const open = state.topics.filter(t => isOpen(t) && !t.hold && threads.has(t.thread));
  for (const t of open) closeQuestion(state, t, "resolved", now);
  return open.length > 0;
}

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
    const added = state.topics.at(-1)!, late = clean(t.closed?.question, 400);
    if (isOpen(added)) { added.asked = count(t.asked) || added.at; added.idle = count(t.idle); if (t.hold === true) added.hold = true; }
    else if (late && openPhase(t.closed?.phase)) added.closed = { question: late, phase: t.closed.phase, at: count(t.closed.at) };
  }
  if (Array.isArray(v.traits)) state.traits = v.traits.slice(0, MAX_TRAITS).flatMap((t): MentorTrait[] => {
    const name = clean(t?.name, 100), text = clean(t?.text, 320), aspect = aspects.find(a => a === t?.aspect), evidence = clean(t?.evidence, 300);
    return name && text && aspect ? [{ name, text, aspect, seen: count(t.seen) || 1, first: count(t.first), at: count(t.at), ...(evidence ? { evidence } : {}) }] : [];
  });
  if (Array.isArray(v.hunts)) state.hunts = v.hunts.slice(0, MAX_HUNTS).flatMap((h): MentorHunt[] => {
    const topic = clean(h?.topic, 100), feedback = clean(h?.feedback, 320), outcome = (["open", "found", "told", "dropped"] as const).find(o => o === h?.outcome);
    if (!topic || !feedback || !outcome) return [];
    const rating = count(h.rating);
    return [{ topic, feedback, outcome, thread, work: clean(h.work, 140), first: count(h.first), at: count(h.at), steps: count(h.steps) || 1, hints: Math.min(4, count(h.hints)), ...(rating >= 1 && rating <= 5 ? { rating } : {}) }];
  });
  if (Array.isArray(v.notes)) state.notes = v.notes.slice(0, MAX_NOTES).flatMap((n): MentorNote[] => {
    const text = clean(n?.text, 400), topic = clean(n?.topic, 100);
    if (!text || !topic || !["behaviour", "work", "question"].includes(n.kind)) return [];
    const reason = (["moved on", "timed out", "skipped", "resolved"] as const).find(r => r === n.reason);
    return [{ kind: n.kind, topic, work: clean(n.work, 140), text, at: count(n.at), ...(reason ? { reason } : {}) }];
  });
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

/** Something worth remembering that needs no answer: it opens no topic and asks nothing. */
export function readNote(input: Record<string, unknown>): MentorNote | undefined {
  if (input.result !== "observe" && input.result !== "log") return;
  const { result, topic, work, feedback, question, evidence, rating, insight } = parseInput(assessmentFields, input);
  if (question || rating || insight || (evidence && result === "log")) throw bad("An observation takes topic, aspect, feedback and maybe evidence. A work log takes topic, work and feedback.");
  return { kind: result === "observe" ? "behaviour" : "work", topic, work: work ?? "", text: feedback, at: Date.now() };
}

export function assess(state: MentorState, input: Record<string, unknown>, thread: string, answers: string[], replies: string[]): MentorTopic {
  const { result, topic, work, feedback, question, evidence, rating, insight } = parseInput(assessmentFields, input);
  const old = findTopic(state, topic);
  if (!old && state.topics.length >= MAX_TOPICS) throw bad("This profile is full. Continue an existing topic.");
  const t: MentorTopic = { topic: old?.topic ?? topic, attempts: 0, phase: "explore", question: "", ...old,
    thread, at: Date.now(), idle: 0, feedback, work: work ?? old?.work ?? "" };
  const ask = (phase: OpenPhase): MentorTopic => ({ ...t, question, phase, asked: t.at, closed: undefined });
  if (result === "park") {
    if (!old || !openPhase(old.phase)) throw bad("There is no open question on this topic.");
    if (question || rating || evidence || insight) throw bad("Only say why the question is being set aside.");
    return { ...t, phase: old.phase === "review" && old.demonstrated ? "complete" : "explore", question: "", hold: undefined,
      closed: { question: old.question, phase: old.phase, at: t.at } };
  }
  if (["ask", "review", "stop"].includes(result) && !question) throw bad("Give one specific question or exercise.");
  if (result === "coach" || result === "ask" || result === "review" || result === "stop") {
    if (rating || evidence || insight) throw bad("Coaching and questions carry no rating. Assess a direct answer first.");
    if (result === "coach") return t;
    if (result === "stop") return { ...ask(t.phase === "complete" ? "review" : openPhase(t.phase) ? t.phase : "explain"), hold: true };
    if (result === "review" && old?.phase !== "complete") throw bad("Review only a demonstrated topic with no pending check.");
    if (result === "ask" && (t.phase === "complete" || t.phase === "review")) throw bad("Use review to retest a demonstrated topic.");
    return ask(result === "review" ? "review" : t.phase === "practice" || t.closed?.phase === "practice" ? "practice" : "explain");
  }
  // Everything else is a grade. It must never be lost to bookkeeping: the stage follows from the rating and what was asked before.
  if (!rating) throw bad("A grade needs a rating from 1 to 5.");
  const letters = (s: string) => key(s).replace(/[^\p{L}\p{N}]/gu, "");
  const quote = letters(evidence ?? "");
  const answer = (quote && answers.find(a => letters(a).includes(quote))) || answers[0] || "";
  if (rating > 2 && letters(answer).length < 12) throw bad("That message is too short to show understanding. Rate it 1 or 2, or ask for the reasoning.");
  if (letters(answer).length >= 40 && replies.some(r => letters(r).includes(letters(answer)))) throw bad("They repeated your own words. That shows nothing: ask for it in theirs.");
  const from = isOpen(t) ? t.phase : t.closed?.phase ?? t.phase; // a late answer to a question that had closed still counts
  const kind: MentorCheck["result"] = rating <= 2 ? "retry" : from === "review" || from === "complete" ? "recall" : from === "practice" && rating >= 4 ? "pass" : "practice";
  const score = kind === "practice" ? 3 : rating; // 4 and 5 are for applying it on their own, after explaining it
  t.attempts++;
  t.last = { topic: t.topic, at: t.at, evidence: quote && letters(answer).includes(quote) ? evidence : answer.trim().slice(0, 300), feedback, rating: score, result: kind, insight };
  if (kind === "pass" || kind === "recall") {
    return { ...t, phase: "complete", question: "", hold: undefined, closed: undefined, demonstrated: kind === "pass" ? { at: t.at, feedback } : t.demonstrated ?? { at: t.at, feedback } };
  }
  const phase: OpenPhase = kind === "practice" || from === "practice" ? "practice" : "explain";
  if (question) return { ...ask(phase), hold: kind === "practice" ? undefined : t.hold };
  // No follow-up: a wrong answer leaves the same question standing, a sound one waits for its exercise.
  if (kind === "retry" && isOpen(t)) return { ...t, phase };
  return { ...t, phase: "explore", question: "", hold: undefined, closed: { question: t.question || t.closed?.question || t.topic, phase, at: t.at } };
}

/** Only replace topics staged by this reply. Unrelated simultaneous work and learner edits survive. */
export function applyTopics(current: MentorState, updates: MentorTopic[]): MentorState {
  const names = new Set(updates.map(t => key(t.topic)));
  const checks = updates.flatMap(t => t.last && t.last !== findTopic(current, t.topic)?.last ? [t.last] : []);
  return { ...current, topics: [...updates, ...current.topics.filter(t => !names.has(key(t.topic)))],
    checks: [...checks, ...current.checks].slice(0, MAX_CHECKS) };
}
