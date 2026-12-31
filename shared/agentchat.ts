import type { Rules } from "./channelflow.ts";
import type { Card, ChannelWorkspace } from "./channel.ts";
import type { Poll } from "./poll.ts";
import type { AskKind, FormField } from "./asks.ts";
import type { PersonaPick, PersonaRef } from "./persona.ts";
import type { Desk, DeskPlace } from "./desk.ts";
import type { Kept, Reaction, Receipt, Seen } from "./follow.ts";

// Agent chat: the normalised shape of a conversation with a coding agent, shared by the daemon (which produces it from each
// CLI's own output format) and the dashboard (which renders it). Every agent, however different its CLI, ends up as these blocks.

/** One piece of an assistant reply, in the order it happened. */
export type Block =
  | { k: "text"; text: string }
  | { k: "tool"; id: string; name: string; input: string; status: "running" | "ok" | "error"; output: string; at?: number; endedAt?: number;
      /** Pictures the call returned (a screenshot it read), kept on the device; fetched like any other media. */ images?: { id: string; mime: string; size: number }[] }
  | { k: "error"; text: string }
  // Sent by the agent through the Doroko bridge (shared/bridge.ts):
  /** A question for the person, with optional buttons and/or a free-text answer. The agent waits for it. */
  | { k: "ask"; id: string; question: string; options: string[]; allowText: boolean; state: AskState; answer?: string; at: number } & AskExtra
  /** Something the agent wants the person to notice (also goes to their inbox). */
  | { k: "notice"; level: "info" | "success" | "warn" | "error"; title: string; body: string }
  /** One progress indicator per reply, updated in place. */
  | { k: "progress"; label: string; value?: number; max?: number; done: boolean }
  /** The agent scheduled a follow-up run. */
  | { k: "scheduled"; id: string; title: string; at: number; every?: number }
  /** A small interactive page the agent wrote (shared/widget.ts), run in a sandboxed frame. `data` is JSON text the agent can replace. */
  | { k: "widget"; id: string; title: string; html: string; data?: string; height?: number }
  | { k: "media"; id: string; kind: "image" | "video" | "document"; name: string; mime: string; size: number; caption?: string }
  /** A background process the agent started in the workspace (a dev server, a watcher); updated in place as it runs and ends. */
  | { k: "process"; id: string; name: string; command: string; state: "running" | "exited" | "stopped"; code?: number | null; urls?: string[]; at: number; endedAt?: number }
  /** A named point the agent saved before a risky step; the workspace can be put back to it. */
  | { k: "checkpoint"; id: string; name: string; tree: string; at: number; files: number; restoredAt?: number }
  /** Something the agent is waiting for (a process ending, a port opening, a file changing, a delay); updated when it happens. */
  | { k: "wait"; id: string; what: string; state: "waiting" | "happened" | "timeout" | "cancelled"; resume: boolean; at: number; until: number; detail?: string }
  /** A vote in a channel (shared/poll.ts). The message that asks says the same in words. */
  | { k: "poll" } & Poll
  /** Work an agent had a helper do (daemon/desks.ts): a hidden conversation, whose steps are fetched when it is opened. */
  | { k: "helper"; id: string; /** On this device ("": not started yet). */ thread: string; task: string; state: "waiting" | "running" | "done" | "error" | "stopped"; at: number; endedAt?: number };

/**
 * How a question stands. "open": the reply that asked has ended, but the card can still be answered (staysOpen): the answer
 * then starts the next message in the conversation.
 */
export type AskState = "waiting" | "open" | "answered" | "expired" | "cancelled";
/** What a structured question carries besides its text (shared/asks.ts). `answer` is then JSON (a form, plan or review) or "saved" (a secret). */
export type AskExtra = {
  kind?: AskKind; title?: string;
  /** A plain question that can still be answered after the reply. Never set on an approval: that is only for the step it was asked for. */
  later?: true;
  /** What an approval is for: "shell", a command on another device; "control", acting on another conversation. The dashboard can then offer to allow the rest of this reply's approvals of that kind (each one is still asked here and answered by that browser). */
  scope?: "shell" | "control";
  fields?: FormField[];
  /** A plan, as markdown. */
  markdown?: string;
  /** A review: the diff (git's unified format), whether it was cut, and the files in it. */
  diff?: string; truncated?: boolean; files?: string[];
  /** A secret: the variable and the env file it is written to (the value itself is never stored here). */
  secret?: { name: string; file: string; ignored?: boolean };
};

/** Whether an unanswered card can still be answered once its reply has ended. */
export const staysOpen = (a: AskExtra) => a.kind ? ["form", "plan", "review"].includes(a.kind) : !!a.later;

export type Attachment = { name: string; mime: string; size: number; id: string; /** Not a picture: saved in the device's temporary folder. */ file?: true };

export type Turn = {
  discussion?: string;
  id: string;
  prompt: string;
  attachments: Attachment[];
  startedAt: number;
  endedAt: number; // 0 while running
  state: "running" | "done" | "error" | "stopped";
  blocks: Block[];
  /** What the agent reported using for this reply (not every agent reports every number). */
  /** cached: tokens read from the prompt cache (cheap), counted apart from input. */
  usage?: { input: number; output: number; cost?: number; cached?: number };
  /** The model and effort this reply was asked to use (none: the agent's own default). */
  model?: string; effort?: string;
  /** Reset timestamp supplied by the CLI when it rejected the request. */
  limitResetAt?: number;
  /** File references to include again if this message is interrupted by a usage limit. */
  mentions?: string[];
  /** How it started, including an automatic continuation after a usage limit. */
  via?: "resume" | "schedule" | "steer" | "queue" | "handover" | "widget" | "compact" | "agent" | "event" | "answer" | /** Its personality wrote first: no prompt, and the agent did not run. */ "persona" | /** Its turn in a round: it answers the message above, after the others. No prompt of its own. */ "round" | /** From 0.4.31 only: a message whose tagged personalities answered in the side thread below it. Nothing ran here. */ "call";
  /** An agent's reply that has not started: what it waits for. */
  held?: string;
  /** On an agent's desk: the chat this reply went to. */
  place?: DeskPlace;
  /** A message posted into the conversation before anyone decides whether to answer. */
  message?: { invited: string[]; host?: true; /** A poll, or its result: for everybody, whoever its words name. */ poll?: true };
  presence?: { joined: boolean; people: PersonaRef[]; /** What made them come or go, in a few words. */ why?: string };
  participating?: true;
  /** Another agent asked this one to join: who, and what it decided. */
  invited?: { by: string; answer?: "joined" | "passed" | "failed"; why?: string };
  /** A line on what it is about to do, posted while it works: nobody is called to read it. */
  update?: true;
  /** When a work result was posted into the conversation, if work started earlier. */
  postedAt?: number;
  /** Posted although other agents wrote meanwhile: its drafts had been held often enough. */
  overtaken?: true;
  /** Work reported only in the agent's own DM. */
  privateReply?: true;
  /** Written by an agent called into this conversation, in a session of its own: the conversation's own agent did not see it happen. */
  guest?: true;
  /** Brought over from another agent in a handover (shown as history; the new agent never ran it). */
  imported?: true;
  /** The server's queue job that started it: the same job delivered again (a lost answer) does not start a second reply. */
  job?: string;
  /** This reply was stopped because the person steered the agent with a new message. */
  interrupted?: "steer";
  /** The workspace as this reply started (a git commit object, daemon/turnundo.ts): what "undo this reply" goes back to. */
  snapshot?: string;
  /** The person undid this reply's file changes: when, and what could not be put back. */
  undone?: { at: number; restored: number; removed: number; skipped: string[] };
  /** The personality it was written with. `ask`: a good moment to ask whether they like it; `vote`: what they said (0: closed). */
  persona?: PersonaRef & { ask?: true; vote?: 1 | 0 | -1 };
  /** Which agent asked this, when it was not the person. */
  by?: string;
  /** Agents that read this exchange on their own and left it at that, or at a nod. */
  seen?: Seen[];
  /** Every agent that was given this message to read, however it came to it. */
  reads?: Receipt[];
  /** Reactions of the person and of agents that were called here. */
  reacts?: Reaction[];
  /** It had nothing to say, and at most left a reaction. */
  quiet?: true;
  /** Agents that left the chat because of this message of the person. */
  left?: PersonaRef[];
  /** On an agent's desk: it read what is in `place`, and wrote nothing there. */
  read?: true;
  /** What stayed with it from reading that. */
  kept?: Kept;
  /** Bumped on every change to this turn so a poller only fetches what moved. */
  rev: number;
};

export type MentorProfile = { goal: string; preferences: string; reflection: string };
export type MentorCheck = {
  topic: string; at: number; rating: number; evidence: string; feedback: string;
  result: "retry" | "practice" | "pass" | "recall";
  insight?: string;
};
export type MentorTopic = {
  topic: string; work: string; question: string; feedback: string; attempts: number;
  phase: "explore" | "explain" | "practice" | "complete" | "review";
  thread: string; at: number;
  last?: MentorCheck;
  demonstrated?: { at: number; feedback: string };
  /** When the open question was asked, and how many of the learner's messages in its thread have passed it by. */
  asked?: number; idle?: number;
  /** The mentor stopped the learner here: it stays open until answered or explicitly skipped. */
  hold?: true;
  /** The last question that closed unanswered. A late answer can still be assessed against it. */
  closed?: { question: string; phase: "explain" | "practice" | "review"; at: number };
};
/** Something the mentor noticed about the learner. Seeing it again strengthens it instead of adding another. */
export type MentorTrait = {
  name: string; aspect: "personality" | "work" | "understanding" | "pattern"; text: string;
  seen: number; first: number; at: number; evidence?: string;
};
export type MentorNote = {
  kind: "behaviour" | "work" | "question"; topic: string; work: string; text: string; at: number;
  /** Why a question closed. */
  reason?: "moved on" | "timed out" | "skipped" | "resolved";
};
/** A bug the learner tracked down with the mentor's quiet help: how far they got on their own, and how much had to be given away. */
export type MentorHunt = {
  /** Named by the symptom, never the cause: an open one is shown to the learner. */
  topic: string; work: string; thread: string; first: number; at: number;
  /** Replies spent on it. */
  steps: number;
  /** The strongest hint so far: 0 none, 1 an area, 2 a place, 3 nearly said, 4 told. */
  hints: number;
  outcome: "open" | "found" | "told" | "dropped";
  /** How well they investigated, 1 to 5. Once it is over. */
  rating?: number;
  feedback: string;
};
/** One record for the conversation tree. Most recently touched topics and checks first. */
export type MentorState = {
  profile: MentorProfile;
  topics: MentorTopic[];
  checks: MentorCheck[];
  /** Observations, work done and questions that closed unanswered, newest first. */
  notes?: MentorNote[];
  traits?: MentorTrait[];
  /** Newest first. */
  hunts?: MentorHunt[];
};
/** A conversation's record, for the Learning page. Its notes are read a page at a time (JournalPage): here only when they were made. */
export type LearnerRecord = { id: string; title: string; ws: string; updatedAt: number; learning: MentorState; noted: number[] };
export type JournalEntry = MentorNote & { id: string; ws: string };
/** Newest first. `total`: how many match, on this device. */
export type JournalPage = { entries: JournalEntry[]; total: number };

export type ThreadSummary = {
  /** One way switch. Detailed progress only travels with the open conversation. */
  mentor?: true;
  learning?: MentorState;
  mentorPending?: boolean;
  /** The person told everybody in this channel to stop: nobody reads or works here until they write again. */
  paused?: true;
  /** Agents can be called into this conversation (personalities are on). */
  agents?: true;
  /** The person keeps agents out of it: they cannot read it or write here. */
  agentsOut?: true;
  /** Agents the person asked not to read along here. They still answer when called. */
  notReading?: { id: string; name: string; /** It left by itself: another agent may ask it back. */ own?: true }[];
  /** An agent's own desk: whose. */
  deskOf?: string;
  /** An agent's worker for a card: whose, and which card. */
  worker?: { persona: string; card: string };
  /** The agents that are reading along right now. */
  reading?: PersonaRef[];
  /** Its agent is answering in another thread of this conversation: what is sent here waits for that. */
  busyIn?: { id: string; title: string };
  participants?: (PersonaRef & { status: "reading" | "working"; dm?: string; /** What brought it here. */ why?: string })[];
  id: string; agent: string; ws: string; title: string; createdAt: number; updatedAt: number; turns: number; running: boolean;
  /** When its own last message was (its side threads say theirs). Unlike `updatedAt`, being read, reacted to or renamed does not move it. */
  at?: number;
  model?: string; effort?: string;
  /** Opt-in for this conversation. A pending continuation belongs to exactly one failed turn. */
  autoContinue?: boolean;
  limitWait?: { turn: string; at: number; kind: "reset" | "check" | "busy" };
  /** The running reply is waiting for the person to answer a question. */
  waiting?: boolean;
  /** How the latest reply stands. */
  last?: Turn["state"];
  /** The start of the latest reply, for the conversation list. */
  preview?: string;
  /** This conversation moved to another agent (it is read-only here now). */
  handedOver?: HandedOver;
  /** This conversation was taken over from another agent. */
  from?: HandoverFrom;
  /** Tokens the agent's latest model call read: how big the conversation's active context is (what every next message re-reads). */
  context?: number;
  /** Messages sent while the agent was answering, oldest first: each starts the next reply when the current one finishes. */
  queued?: QueuedView[];
  /** Files and folders pinned to this conversation: given to the agent with every message (relative to the workspace). */
  pins?: string[];
  /** A side thread: opened from one reply of another conversation, with that conversation's history up to it as its starting context. */
  branch?: BranchOf;
  /** The parent message shown above the side thread's own messages. */
  branchOrigin?: BranchOrigin;
  /** This conversation's side threads, by the reply each was opened from. */
  threads?: BranchView[];
  /** Put away: by the person, or (`auto`) after RESOLVE_AFTER_MS without activity. A new message, or reopening it, brings it back. */
  resolved?: Resolved;
  /** What a channel is for (shared/channel.ts). */
  topic?: string;
  channelWorkspaces?: ChannelWorkspace[];
  channelRules?: Rules;
  /** The agent the person chose to run a channel: it hands out the cards and follows up on them. */
  lead?: string;
  /** How many notes its members keep there. */
  notes?: number;
  /** A channel's board: only when that channel itself is read (chat.thread). */
  board?: Card[]; /** How many cards it ever had: the next one gets the number after. */ cardCount?: number; /** The same for its polls. */ pollCount?: number;
  /** The tree it is part of (the main conversation and every side thread below it), when it has side threads: how many of those. */
  family?: number;
};
export type Resolved = { at: number; auto?: true };
/** One conversation in a thread tree. `n`: the reply of its parent it was opened from. With a search: whether it matched, and where. */
export type TreeNode = { id: string; parent?: string; n?: number; depth: number; title: string; turns: number; running: boolean; waiting?: boolean; last?: Turn["state"]; updatedAt: number; preview?: string; resolved?: Resolved;
  /** When its last message was. */ at?: number; /** Which agents wrote in it, the latest first. */ people?: PersonaRef[];
  match?: true; hits?: { reply: number; text: string }[] };
/** Something an agent shared with every conversation of its tree. */
export type SharedNote = { id: string; from: string; title: string; text: string; at: number; /** In a channel: the agent that last wrote it. */ by?: { id: string; name: string } };
export const NOTE = { title: 80, text: 4000, max: 30 } as const;
/** A main conversation and everything below it, each parent before its threads. */
export type ThreadTree = { root: string; nodes: TreeNode[]; notes: SharedNote[] };
export type BranchOf = { parent: string; turn: string; n: number; title: string; at: number; on?: "ask" };
export type BranchOrigin = { name: string; at: number; text: string; attachments?: Attachment[]; media?: Extract<Block, { k: "media" }>[] };
export type BranchView = { /** When its own last message was, and those of the threads below it. */ at?: number; below?: { id: string; at: number }[]; id: string; turn: string; on?: "ask"; title: string; turns: number; running: boolean; waiting?: boolean; last?: Turn["state"]; updatedAt: number; preview?: string; resolved?: Resolved };
export type QueuedView = { id: string; prompt: string; /** Pictures and files. */ images: number; at: number };
/** A message waiting for the running reply to finish (kept with the conversation on the device). */
export type QueuedMessage = { id: string; prompt: string; images?: string[]; files?: string[]; mentions?: string[]; model?: string; effort?: string; at: number; via?: "agent" | "event" | "answer";
  participate?: true; tag?: string[]; only?: boolean } & RoundArgs;
/** Who answers a message in a conversation several personalities take part in. A seat is a personality's id, or "" for the conversation's own agent. */
export type RoundArgs = { seat?: string; /** Who answers after this one, in order. */ next?: string[]; /** How many more replies this message may lead to. */ left?: number };
/** The last one an agent answered (or is answering): messages only for tagged personalities do not count. */
export const lastReplied = (turns: Turn[]) => turns.findLast((t) => t.via !== "call" && !t.guest && !t.message && !t.presence);
/** A reply without a message of the person's right above it. */
export const unprompted = (t: Pick<Turn, "via">) => t.via === "persona" || t.via === "round";
export type HandedOver = { dev: string; device: string; ws: string; thread: string; agent: string; at: number };
export type HandoverFrom = { agent: string; device: string; workspace: string; title: string; fork?: true };
export type Thread = ThreadSummary & {
  effort?: string; session?: string; rev: number; turnList: Turn[];
  /** This is an agent's desk, or a helper of one: never listed with the person's conversations. */
  /** A worker's own copy of the project (daemon/cardtrees.ts): it works there and not in the workspace. */ tree?: string;
  desk?: Desk; helper?: { persona: string; for: string; /** Its worker for a card of a channel (daemon/channelrunner.ts): listed on the agent's own page, never given another task. */ card?: string };
  /** Taken over from another agent: where the full earlier transcript is (a private file on this device), and whether the agent was told. */
  handover?: { from: HandoverFrom; file: string; briefed: boolean };
  /** A side thread's starting context: the parent conversation up to the reply it was opened from (a private file on this device). */
  branchCtx?: { file: string; briefed: boolean; excerpt?: string; /** The personality the person tagged to answer here. */ called?: string; /** The agent that opened it, when it was not the person. */ by?: string };
  /** Which state of its side threads this conversation's agent session was last told about (an index, never their content). */
  threadsKey?: string; /** Which of the person's agents its session was told about. */ teamKey?: string;
  /** What this conversation's agent session was already told about the learner (Mentor Mode). */
  mentorSent?: string[];
  /** The personality picked for this conversation ("": none, by choice), what its session was last told, ones sent away here, and how many replies ago they were asked. */
  persona?: PersonaPick; personaKey?: string; personaKnew?: string[]; personaAvoid?: string[]; personaSince?: number; /** Replies here since the voice last learned from this conversation. */ personaGrown?: number;
  /** Which wording of the Mentor Mode rules this conversation's agent session has. */
  mentorRules?: string;
  /** Which version of the workspace notes this conversation's agent session was last told about (see workspacenotes.notesKey). */
  notesKey?: string;
  /** Claude Code's running total cost for this thread's session, as last reported (its turns show the difference). */
  sessionCost?: number;
  /** Codex reports its session's running token totals: what it had used after the last reply. Only set for a session that was saved, so it can be resumed. */
  sessionTokens?: { input: number; output: number; cached: number };
  /** After "compact": the agent's summary of everything before turn `compactedAt`, which starts the next session instead of the history. */
  summary?: string; compactedAt?: number;
  /** The last reply each agent that watches this chat had read when it last came by. */
  watched?: Record<string, string>;
  attendance?: Record<string, { /** No longer used: nobody is timed out. */ until: number; read?: string; /** What brought it here. */ why?: string; /** The agent that brought it in, when it was not the person. */ brought?: string; /** It reads only what the person writes to everybody there, until it says something or is named. */ once?: true }>;
  /** Legacy markers from when Codex shared a session across side threads. Cleared on the next reply. */
  sessionAt?: number; sessionKnows?: number;
  /** Messages waiting for the running reply to finish (see QueuedMessage). */
  queue?: QueuedMessage[];
  /** When the person last reopened it: it counts as activity, so an old conversation is not resolved again at once. */
  reopenedAt?: number;
  /** On a main conversation: what the agents of its tree shared with each other. */
  shared?: SharedNote[];
  /** When this conversation's agent session was last told about shared notes. */
  /** Its session knows it may react or stay silent (shared/follow.ts QUIET). */ quietTold?: true;
  /** An agent called the main one while it was busy: it answers once it is done. */ asked?: { by: string; said: string } & RoundArgs;
  sharedSeen?: number;
  /** The running reply's agent process (pid and executable name), so a daemon that restarted can stop one it left behind. */
  proc?: { pid: number; bin: string };
};

/** A poll answer: the thread's meta plus only the turns that changed since the caller's revision. */
/** `boot` changes when the daemon restarts: a client holding revisions from before must load the conversation again. */
export type ThreadPoll = { thread: ThreadSummary; rev: number; turns: Turn[]; total: number; boot?: string };

export const LIMITS = {
  prompt: 8000,
  attachments: 500, // per message, pictures and files together: a guard against a runaway request, not a limit anyone should meet
  inlineImages: 20, inlineImageBytes: 15 * 1024 * 1024, // handed to the model directly; further pictures are given as files it can open
  fileBytes: 200 * 1024 * 1024, fileChunk: 144 * 1024, // any other file, and the bytes per piece
  imageBytes: 1_500_000, // after the browser downsizes it; the daemon enforces this too
  chunkBytes: 12 * 1024, // base64 characters per upload message for a picture
  mentions: 20,
  queued: 10, // messages waiting for the running reply, per conversation
  turnBytes: 256 * 1024, // per turn, newest kept
  toolInput: 2000,
  toolOutput: 4000,
  stepImages: 8, replyImages: 60, // pictures kept from one tool call, and from all of a reply's
  threads: 100, // conversations kept per device (resolved ones too); starting a new one deletes the least recently active beyond this
} as const;

/** A conversation (or side thread) without activity for this long counts as resolved. */
export const RESOLVE_AFTER_MS = 7 * 24 * 3600_000;

/** How an agent shows an image to the person: a markdown image whose address is `doroko-image:<path inside the workspace>`. */
export const IMAGE_SCHEME = "doroko-image:";

/** Added to what the agent is told (never to what the person sees). Short on purpose. */
export const AGENT_PREAMBLE =
  "You are being used through Doroko with full CLI permissions. Follow the user's request and use the tools available in the selected agent CLI. " +
  "To show the user an image that exists inside this workspace (a screenshot, a diagram, a chart), write it as a markdown image whose " +
  "address is doroko-image: followed by the path relative to the workspace root, for example ![login page](doroko-image:docs/login.png). " +
  "Only png, jpg, gif, webp, svg and similar image files can be shown. Keep replies concise and use markdown.";

/** Text size of a block, for keeping a turn within LIMITS.turnBytes. */
export function blockBytes(b: Block): number {
  switch (b.k) {
    case "text": case "error": return b.text.length;
    case "tool": return b.input.length + b.output.length;
    case "ask": return b.question.length + (b.answer?.length ?? 0) + b.options.join("").length + (b.markdown?.length ?? 0) + (b.diff?.length ?? 0) + (b.fields ? JSON.stringify(b.fields).length : 0);
    case "notice": return b.title.length + b.body.length;
    case "progress": return b.label.length;
    case "scheduled": return b.title.length;
    case "widget": return b.html.length + (b.data?.length ?? 0);
    case "media": return b.name.length + (b.caption?.length ?? 0) + 64;
    case "process": return b.name.length + b.command.length + (b.urls?.join("").length ?? 0) + 64;
    case "checkpoint": return b.name.length + 96;
    case "wait": return b.what.length + (b.detail?.length ?? 0) + 64;
    case "helper": return b.task.length + 64;
    case "poll": return JSON.stringify(b).length;
  }
}
