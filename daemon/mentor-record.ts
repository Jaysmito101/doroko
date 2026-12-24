import type { MentorBrief, MentorCheck, MentorNote, MentorState, MentorTopic, MentorTrait } from "../shared/agentchat.ts";
import { assessmentFields } from "./bridge/capabilities/mentor.ts";
import { parseInput } from "./bridge/input.ts";
import { bad } from "./bridge/types.ts";

export const startMentor = (): MentorState => ({ profile: { goal: "", preferences: "", reflection: "" }, topics: [], checks: [] });
const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
const key = (s: string) => normalize(s).toLowerCase();
export const findTopic = (state: MentorState, name: string) => state.topics.find(t => key(t.topic) === key(name));
const MAX_CHECKS = 80;
const MAX_TOPICS = 100;
const MAX_NOTES = 200;
const MAX_TRAITS = 60;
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
  const origins = new Map<string, MentorTrait>(), traits = new Map<string, MentorTrait>(), topics = new Map<string, MentorTopic>();
  for (const t of states.flatMap(s => s.traits ?? [])) {
    const id = key(t.name) + "\0" + t.first, old = origins.get(id);
    if (!old || t.seen > old.seen) origins.set(id, t);
  }
  for (const t of origins.values()) {
    const old = traits.get(key(t.name));
    traits.set(key(t.name), old ? { ...(t.at > old.at ? t : old), seen: old.seen + t.seen, first: Math.min(old.first, t.first) } : t);
  }
  for (const t of states.flatMap(s => s.topics)) if (t.last || t.demonstrated) {
    const old = topics.get(key(t.topic));
    if (!old || t.at > old.at) topics.set(key(t.topic), t);
  }
  const uniq = (k: "goal" | "preferences" | "reflection") => [...new Set(states.map(s => s.profile[k]).filter(Boolean))];
  return {
    goals: uniq("goal"), preferences: uniq("preferences"), reflections: uniq("reflection"),
    traits: [...traits.values()].sort((a, b) => b.seen - a.seen || b.at - a.at),
    topics: [...topics.values()].sort((a, b) => b.at - a.at),
    work: states.flatMap(s => s.notes ?? []).filter(n => n.kind === "work").sort((a, b) => b.at - a.at),
  };
}

export const briefFor = (state: MentorState, thread: string) => state.briefs?.find(b => b.thread === thread);
export function setBrief(state: MentorState, thread: string, brief: MentorBrief | null) {
  state.briefs = [...(brief ? [brief] : []), ...(state.briefs ?? []).filter(b => b.thread !== thread)];
}
/** Quoting the learner keeps the mentor from inventing what they want. */
export function readBrief(input: Record<string, unknown>, thread: string, said: string[]): MentorBrief {
  const { topic, feedback, evidence, done, question, rating, insight } = parseInput(assessmentFields, input);
  if (question || rating || insight) throw bad("A brief takes topic, feedback (your plan), done and evidence.");
  if (!done) throw bad("Say what observable result will show that this is done.");
  const want = normalize(evidence ?? "");
  if (want.replace(/[^\p{L}\p{N}]/gu, "").length < 12 || !said.some(s => normalize(s).includes(want))) {
    throw bad("Quote what the learner wants from their own messages in this thread. If they haven't said it clearly, ask them.");
  }
  return { thread, task: topic, want, plan: feedback, done, at: Date.now() };
}
/** Only a clear go-ahead approves a brief. Anything else is treated as more discussion. */
export const approves = (s: string) =>
  /^\s*(go\b|yes\b|yep\b|yeah\b|ok(ay)?\b|sure\b|do it\b|build it\b|please do\b|proceed\b|approved?\b|start\b|looks good\b|sounds good\b|lgtm\b)/i.test(s) &&
  !/\b(don['’]?t|do not|not yet|wait|hold on|stop|cancel|but first|no)\b|\?/i.test(s);

/** Close questions the conversation has left behind: at most one ordinary question stays open per thread. */
export function sweep(state: MentorState, now = Date.now()): boolean {
  const seen = new Set<string>();
  let changed = false;
  if (state.briefs?.some(b => now - b.at >= QUESTION_MS)) { state.briefs = state.briefs.filter(b => now - b.at < QUESTION_MS); changed = true; }
  for (const t of state.topics.filter(t => isOpen(t) && !t.hold).sort((a, b) => askedAt(b) - askedAt(a))) {
    const reason = now - askedAt(t) >= QUESTION_MS ? "timed out" : seen.has(t.thread) || (t.idle ?? 0) >= QUESTION_IDLE ? "moved on" : undefined;
    if (reason) { closeQuestion(state, t, reason, now); changed = true; } else seen.add(t.thread);
  }
  return changed;
}
/** Putting a thread away also puts its ordinary questions away. */
export function closeThreads(state: MentorState, threads: Set<string>, now = Date.now()): boolean {
  const open = state.topics.filter(t => isOpen(t) && !t.hold && threads.has(t.thread));
  for (const t of open) closeQuestion(state, t, "resolved", now);
  const briefs = state.briefs?.length ?? 0;
  if (briefs) state.briefs = state.briefs!.filter(b => !threads.has(b.thread));
  return open.length > 0 || briefs !== (state.briefs?.length ?? 0);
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

export function assess(state: MentorState, input: Record<string, unknown>, thread: string, answer: string, previous: string[]): MentorTopic {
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
  if (["ask", "retry", "practice", "review", "stop"].includes(result) && !question) throw bad("Give one specific question or exercise.");
  if (result === "coach" || result === "ask" || result === "review" || result === "stop") {
    if (rating || evidence || insight) throw bad("Coaching and questions carry no rating. Assess a direct answer first.");
    if (result === "coach") return t;
    if (result === "stop") return { ...ask(t.phase === "complete" ? "review" : openPhase(t.phase) ? t.phase : "explain"), hold: true };
    if (result === "review" && old?.phase !== "complete") throw bad("Review only a demonstrated topic with no pending check.");
    if (result === "ask" && (t.phase === "complete" || t.phase === "review")) throw bad("Use review to retest a demonstrated topic.");
    return ask(result === "review" ? "review" : t.phase === "practice" || t.closed?.phase === "practice" ? "practice" : "explain");
  }
  if (!validRating(result, rating)) throw bad("Rate retry 1–2, practice 3, pass 4–5 or recall 3–5.");
  if (!isOpen(t) && t.closed) t.phase = t.closed.phase; // a late answer to a question that had closed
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
  if (result === "retry") return ask(t.phase === "practice" ? "practice" : "explain");
  if (result === "practice") return { ...ask("practice"), hold: undefined };
  return { ...t, phase: "complete", question: "", hold: undefined, closed: undefined, demonstrated: result === "pass" ? { at: t.at, feedback } : t.demonstrated };
}

/** Only replace topics staged by this reply. Unrelated simultaneous work and learner edits survive. */
export function applyTopics(current: MentorState, updates: MentorTopic[]): MentorState {
  const names = new Set(updates.map(t => key(t.topic)));
  const checks = updates.flatMap(t => t.last && t.last !== findTopic(current, t.topic)?.last ? [t.last] : []);
  return { ...current, topics: [...updates, ...current.topics.filter(t => !names.has(key(t.topic)))],
    checks: [...checks, ...current.checks].slice(0, MAX_CHECKS) };
}
