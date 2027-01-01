import { EMOTES, REACTIONS } from "../../../shared/follow.ts";
import { NOTE } from "../../../shared/agentchat.ts";
import { CARD, CARD_STATES, PRIORITIES, type CardState, type Priority } from "../../../shared/channel.ts";
import { POLL, pollChange } from "../../../shared/poll.ts";
import { ApiError, bad, spend, type Action, type Field, type Session, type TeamHooks } from "../types.ts";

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
  name: "react", method: "POST", path: "/react", summary: "React to the person's message or another agent's reply. You can still send a reply afterwards.",
  input: [{ name: "mark", type: "enum", values: [...EMOTES], required: true, desc: EMOTES.map((e) => `${e} ${REACTIONS[e]}`).join(", ") }, { name: "to", type: "string", max: 61, desc: '"message": the one you answer (default). "answer": the coding agent\'s last reply. "@name": that agent\'s last reply.' }, { name: "note", type: "string", max: 90, desc: "Why, in a few words." }],
  run: (s, i) => { spend(s, "react", 6, "reactions"); return teamOf(s).react({ mark: i.mark, to: i.to, note: i.note }); },
};
export const board: Action = {
  name: "board", method: "POST", path: "/board", summary: "The board of the channel you are answering in: who does what. With no input it shows the cards, with only an \"id\" that card and who did what to it. With \"id\" and anything else it changes that card, with a \"title\" and no id it adds one.", markdown: true,
  input: [{ name: "id", type: "string", max: 10, desc: "The card to change: its number." }, { name: "title", type: "string", max: CARD.title, desc: "What is to be done, in one line." }, { name: "note", type: "text", max: CARD.note, desc: "Details, or the result when it is done. Replaces the old note." },
    { name: "state", type: "enum", values: Object.keys(CARD_STATES), desc: "todo (default), doing, review, done or cancelled. Cancel unfinished work with cancelled; it keeps its revisions and cannot be restarted." }, { name: "priority", type: "enum", values: Object.keys(PRIORITIES), desc: "Only when it matters what comes first." }, { name: "after", type: "string", max: 150, desc: 'The cards that have to be finished first, as "3, 5", or "none". Replaces what was there. Only real needs: it cannot start before they are done and merged, and whoever has it is called then.' }, { name: "file", type: "string", max: 200, desc: "One file to add, as evidence or material: the name of something the person attached here, of a picture, video or document on your reply (your worker puts it there with media.send), or a path in your home. At most 24 MB." }, { name: "who", type: "string", max: 60, desc: 'Whose it is: a member\'s name, "me", "person" or "nobody". They are not called by this: write their @name in your reply.' }],
  run: (s, i) => { spend(s, "board", 20, "uses of the board"); return teamOf(s).board({ ...(i.id ? { id: i.id.replace(/^#/, "") } : {}), ...(i.priority ? { priority: i.priority as Priority } : {}), ...(i.title ? { title: i.title } : {}), ...(i.note === undefined ? {} : { note: i.note }), ...(i.state ? { state: i.state as CardState } : {}), ...(i.who ? { who: i.who } : {}), ...(i.after ? { after: i.after } : {}), ...(i.file ? { file: i.file } : {}) }); },
};
export const notes: Action = {
  name: "notes", method: "POST", path: "/notes", summary: "The shared notes of the channel you are answering in, which every member can read, add, edit and delete. With no input it lists them, with only an \"id\" it shows that note in full. \"title\" and \"text\" without an id add one; with an id they change it.", markdown: true,
  input: [{ name: "id", type: "id", desc: "The note, from the list." }, { name: "title", type: "string", max: NOTE.title, desc: "What it is about, clear from the title alone." },
    { name: "text", type: "text", max: NOTE.text, desc: "The whole note: decisions, facts, paths. Replaces the old text, so read it before you edit. Never secrets." }, { name: "delete", type: "boolean", desc: "true, with an id: delete the note, for everybody." }],
  run: (s, i) => { spend(s, "notes", 20, "uses of the channel's notes"); return teamOf(s).notes({ ...(i.id ? { id: i.id } : {}), ...(i.title === undefined ? {} : { title: i.title }), ...(i.text === undefined ? {} : { text: i.text }), ...(i.delete ? { delete: true } : {}) }); },
};
export const poll: Action = {
  name: "poll", method: "POST", path: "/poll", summary: "A poll in the channel or thread you are answering in: the way to settle a choice there. Every agent in it and the person can vote, and all see who voted for what. \"question\" and \"options\" start one, an \"id\" with \"vote\" votes, with \"close\" ends it. Only an \"id\" shows that poll, no input the latest ones.", markdown: true,
  input: [{ name: "id", type: "string", max: 10, desc: "The poll: its number." }, { name: "question", type: "string", max: POLL.question, desc: "What is to be decided, clear without the messages before it." },
    { name: "options", type: "string[]", max: POLL.option, maxItems: POLL.options, desc: `2 to ${POLL.options} different answers.` }, { name: "multiple", type: "boolean", desc: "Several options may be picked." },
    { name: "vote", type: "string", max: 40, desc: 'The number of your option ("2"), or of several ("1,3"). Voting again replaces your vote. With a new poll: your own vote on it.' }, { name: "close", type: "boolean", desc: "true: end your poll. It also ends once everybody has voted, and the result is posted for all." }],
  run: (s, i) => {
    const id = i.id?.replace(/^#/, ""), picks = i.vote?.split(/[\s,]+/).filter(Boolean).map((x: string) => Number(x.replace(/^#/, "")) - 1);
    const asks = i.question !== undefined || i.options !== undefined, does = asks || picks || i.close;
    const q = does ? pollChange({ ...(id ? { id } : {}), ...(asks ? { question: i.question, options: i.options } : {}), ...(asks && i.multiple ? { multi: true } : {}), ...(picks ? { picks } : {}), ...(i.close ? { close: true } : {}) }) : id ? { id } : {};
    if (!q) throw bad(`give a "question" and 2 to ${POLL.options} different "options", or an "id" with either "vote" (option numbers) or "close"`);
    spend(s, "poll", 12, "uses of polls"); return teamOf(s).poll(q);
  },
};
export const asset: Action = {
  name: "asset", method: "POST", path: "/asset", summary: "Save a file of a card (a screenshot, a video, a document) to your home, to look at it.",
  input: [{ name: "id", type: "string", max: 10, required: true, desc: "The card's number." }, { name: "file", type: "string", max: 200, required: true, desc: "The file's name, as chat.board shows it." }],
  answer: '{"path", "size", "note"}', run: (s, i) => { spend(s, "asset", 10, "files of cards"); return teamOf(s).asset({ id: i.id.replace(/^#/, ""), file: i.file }); },
};
/** Where a message of chat.send goes inside the conversation: "thread", the main one, or one of its threads. */
export const inside: Field[] = [
  { name: "title", type: "string", max: 80, desc: 'With "thread": what it is about, in a few words.' },
  { name: "under", type: "string", max: 61, desc: 'With "thread", in a channel: whose last message it goes under: "@Name", "person" or "me". Left out: the last message you read.' },
  { name: "another", type: "boolean", desc: 'With "thread": open it although an open thread is close to it.' },
];
export const mapped: Action = {
  name: "threads", method: "GET", path: "/threads", summary: "The threads of the conversation you are in: where you are, which are open, who is in them, what is unread. With \"search\" what was said in them. With an \"id\" it changes a thread that an agent opened: a new title, or \"resolve\" with the \"result\", which is posted in the main conversation.", markdown: true,
  input: [{ name: "id", type: "string", max: 16, desc: "The thread to change. Left out: the one you are in." }, { name: "title", type: "string", max: 80, desc: "Its new name." }, { name: "resolve", type: "boolean", desc: "true: it is settled, close it. false: open it again." },
    { name: "result", type: "text", max: 2000, desc: "With resolve: what came of it, in a line or two." }, { name: "search", type: "string", max: 100, desc: "Words to look for in every message." }],
  run: (s, i) => { spend(s, "threads", 20, "uses of the threads"); return teamOf(s).threads({ ...(i.id ? { id: i.id } : {}), ...(i.title ? { title: i.title } : {}), ...(i.resolve === undefined ? {} : { resolve: i.resolve }), ...(i.result?.trim() ? { result: i.result.trim() } : {}), ...(i.search?.trim() ? { search: i.search.trim() } : {}) }); },
};
