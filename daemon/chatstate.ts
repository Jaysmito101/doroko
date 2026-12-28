import type { Thread } from "../shared/agentchat.ts";

/** What agentchat.ts and desks.ts share. In a module of its own, because each needs the other and either may be loaded first. */
export type Live = { proc: Bun.Subprocess | null; stopped: boolean; steered?: boolean; done?: Promise<void> };
export const threads = new Map<string, Thread>();
export const live = new Map<string, Live>(); // thread id -> its running turn's process
/** Agents with a session of their own: desks.ts puts itself here. */
export const hooks: { desks?: Pick<typeof import("./desks.ts"), "call" | "talk" | "nextIn" | "callNamed" | "stopIn" | "stopTurn" | "compact" | "stop" | "deskOf" | "reachable" | "closed" | "lurk" | "readingIn" | "forget" | "widgetAway" | "answerAway" | "joinConversation" | "bringGuests" | "presenceOf" | "checkConversation" | "leaveConversation" | "unreadBeforeReply" | "replyContext" | "checkedReplyContext" | "holdStaleReply" | "RECHECK_REPLY"> & { teamOf: typeof import("./team.ts").team } } = {};
