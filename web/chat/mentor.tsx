import type { MentorState, MentorTopic } from "../../shared/agentchat.ts";
import { Icon } from "../icons.tsx";
import { useFlag } from "../prefs.ts";
import { href } from "../router.ts";
import { Button, Card, Section } from "../ui.tsx";

export const useMentorDefault = () => useFlag("mentor", false);

export function MentorSettings() {
  const [enabled, setEnabled] = useMentorDefault();
  return <Section title="Conversations">
    <Card><div class="row">
      <div>
        <div class="card-title">Mentor Mode</div>
        <div class="faint small">Start new chats in this browser with a tutor. Your mentor makes sure you know what you want, challenges assumptions, and decides when to guide you and when to do the work. Once enabled for a thread, it stays on.</div>
      </div>
      <Button sm aria-label="Mentor Mode for new chats" aria-pressed={enabled} class={enabled ? "btn-on" : ""} onClick={() => setEnabled(!enabled)}>{enabled ? "On" : "Off"}</Button>
    </div></Card>
  </Section>;
}

export const stages = { explore: "Exploring", explain: "Explain it", practice: "Try it", review: "Refresher", complete: "Demonstrated" };
export const ratings = ["Not rated", "Misconception", "Partial", "Explains it", "Applies it", "Transfers it"];
export const isOpen = (t: MentorTopic) => t.phase !== "explore" && t.phase !== "complete";
// A cached conversation may still hold the record from before profiles.
const topicsOf = (s?: MentorState) => Array.isArray(s?.topics) ? s.topics : [];

/** The question waiting for an answer in this thread, most recent first. */
export const openCheck = (state: MentorState | undefined, thread: string) => topicsOf(state).find(t => t.thread === thread && isOpen(t));

export function Rating({ value = 0 }: { value?: number }) {
  return <span class="mentor-rating" role="img" aria-label={value ? `Rated ${value} of 5: ${ratings[value]}` : ratings[0]}>
    {[1, 2, 3, 4, 5].map(n => <i key={n} class={n <= value ? "on" : ""} />)}<span>{ratings[value]}</span>
  </span>;
}

/** In the conversation's header: the latest grade and how many questions are open. Opens the Learning page on this conversation. */
export function MentorChip({ state, threadId, mainId }: { state?: MentorState; threadId: string; mainId?: string }) {
  const topics = topicsOf(state);
  const now = openCheck(state, threadId) ?? topics.find(t => t.thread === threadId) ?? topics[0];
  const waiting = topics.filter(isOpen).length;
  return <a class="ctx-btn mentor-chip" href={href(["learn"], { chat: mainId ?? threadId })} title={now ? `${stages[now.phase]}: ${now.topic}` : "Your learning profile"}
    aria-label={`Mentor Mode: your learning profile${now?.last ? `, last grade ${now.last.rating} of 5` : ""}${waiting ? `, ${waiting} open` : ""}`}>
    <Icon name="mentor" size={16} /><span class="desk-only">{now?.last ? `${now.last.rating}/5` : "Mentor"}</span>
    {waiting > 0 && <span class="git-n">{waiting}</span>}
  </a>;
}
