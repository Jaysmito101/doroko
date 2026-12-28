import { EMOTES, REACTIONS } from "../../../shared/follow.ts";
import { ApiError, spend, type Action, type Field, type Session, type TeamHooks } from "../types.ts";

/** The person's agents, for whoever answers in a chat: its own coding agent, or one of them (daemon/team.ts). Part of the chat capability of both. */
export const teamOf = (s: Session): TeamHooks => { if (!s.hooks.team) throw new ApiError(409, "the person's agents cannot be reached from here"); return s.hooks.team; };
export const where: Field = { name: "where", type: "string", max: 16, desc: 'With @name, where it answers: "here" (default), "thread": a new side thread of this chat, "main": the main conversation, or the id of one of its threads. "private" (agents only): straight to it, not shown in the chat.' };

export const people: Action = { name: "people", method: "GET", path: "/people", summary: "The person's agents: who there is, what they are good at, and what they are doing.", markdown: true, run: (s) => teamOf(s).list() };
export const reading: Action = {
  name: "reading", method: "POST", path: "/reading", summary: "Have an agent stop reading along in this chat and its side threads, or start again. Only when the person asks for it.",
  input: [{ name: "on", type: "boolean", required: true, desc: "false: stop. true: read along again." }, { name: "agent", type: "string", max: 60, desc: 'Its name, or "all". An agent leaves this out for itself.' }, { name: "note", type: "string", max: 90, desc: "When it stops: why, in a few words. The person sees it." }],
  run: (s, i) => { spend(s, "reading", 6, "changes to who reads along"); return teamOf(s).reading({ on: i.on, ...(i.agent ? { agent: i.agent } : {}), ...(i.note ? { note: i.note } : {}) }); },
};
export const invite: Action = {
  name: "invite", method: "POST", path: "/invite", summary: "Ask one of the person's agents privately whether it wants to join this chat. It reads what was said here and decides for itself: if it joins, it stays and reads along; if not, only you are told.",
  input: [{ name: "agent", type: "string", max: 60, required: true, desc: "Its name, from chat.people." }, { name: "note", type: "string", max: 600, required: true, desc: "Why you want it here, in a sentence. If it joins, the person sees the beginning." }, { name: "timeoutSec", type: "integer", min: 0, maxValue: 100, desc: "Most seconds to wait for its decision (default 45, 0: do not wait)." }],
  answer: '{"status": "joined" | "passed" | "asked" (not decided yet) | "failed", "why"?, "note"?}',
  run: (s, i) => { spend(s, "invite", 3, "invitations"); return teamOf(s).invite({ agent: i.agent, note: i.note.trim(), sec: i.timeoutSec ?? 45 }); },
};
export const react: Action = {
  name: "react", method: "POST", path: "/react", summary: "Put a reaction on a message, as people do when a word would be too much. Your reply still stands beside it.",
  input: [{ name: "mark", type: "enum", values: [...EMOTES], required: true, desc: EMOTES.map((e) => `${e} ${REACTIONS[e]}`).join(", ") }, { name: "to", type: "string", max: 61, desc: '"message": the one you answer (default). "answer": the coding agent\'s last reply. "@name": that agent\'s last reply.' }, { name: "note", type: "string", max: 90, desc: "Why, in a few words." }],
  run: (s, i) => { spend(s, "react", 6, "reactions"); return teamOf(s).react({ mark: i.mark, to: i.to, note: i.note }); },
};
export const post: Action = {
  name: "post", method: "POST", path: "/post", summary: "Say something yourself in a side thread or the main conversation, without starting anyone, when the person wants it there and not here.",
  input: [{ name: "message", type: "text", max: 12_000, required: true, desc: "Markdown. Then only say here, in a few words, that it is there." }, { name: "where", type: "string", max: 16, required: true, desc: '"thread": a new side thread of this chat, "main": the main conversation, or the id of one of its threads.' }],
  answer: '{"thread", "link"}', run: (s, i) => { spend(s, "post", 4, "posts"); return teamOf(s).post({ message: i.message.trim(), where: i.where }); },
};
