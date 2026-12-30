import { randomBytes } from "node:crypto";
import type { Thread, Turn } from "../shared/agentchat.ts";
import { isChannel } from "../shared/channel.ts";
import { YOU } from "../shared/follow.ts";
import { refOf } from "../shared/persona.ts";
import { type Poll, type PollChange, type Voter, pollAsk, pollResult, voted } from "../shared/poll.ts";
import * as chat from "./agentchat.ts";
import * as desks from "./desks.ts";
import type { Logger } from "./log.ts";
import * as personas from "./persona.ts";

/** Polls in a channel and its side threads. A vote starts nobody; a new poll, and the news that it is decided, are messages everybody there reads. */
type PollBlock = { k: "poll" } & Poll;
export const pollsIn = (t: Thread) => t.turnList.flatMap((turn) => turn.blocks.flatMap((b) => b.k === "poll" ? [{ t, turn, poll: b }] : []));
/** Of the whole channel, newest first. */
export const allPolls = (t: Thread) => chat.kit.familyThreads(t).flatMap(pollsIn).sort((a, b) => b.poll.at - a.poll.at);

function say(logger: Logger, t: Thread, by: Voter, text: string, poll?: PollBlock) {
  const now = Date.now(), p = by.id === YOU ? undefined : personas.get(by.id), base = { id: randomBytes(6).toString("hex"), attachments: [], startedAt: now, endedAt: now, state: "done" as const, rev: 0 };
  const turn: Turn = p ? { ...base, prompt: "", via: "persona", guest: true, persona: refOf(p), blocks: [{ k: "text", text }, ...(poll ? [poll] : [])] }
    : { ...base, prompt: text, quiet: true, message: { invited: [], poll: true }, blocks: poll ? [poll] : [] };
  chat.appendConversationTurn(t, turn);
  desks.bringGuests(t); desks.checkConversation(logger, t);
}

export function changePoll(logger: Logger, t: Thread, c: PollChange, by: Voter): Poll {
  const root = chat.kit.familyThreads(t)[0]!;
  if (!isChannel(root)) throw new Error("only a channel has polls");
  if (!("id" in c)) {
    const { picks, ...ask } = c, fresh: Poll = { ...ask, id: String((root.pollCount ?? 0) + 1), by, at: Date.now(), votes: [] }, poll: PollBlock = { k: "poll", ...(picks ? voted(fresh, by, picks) : fresh) };
    root.pollCount = Number(poll.id); chat.kit.save(root);
    say(logger, t, by, pollAsk(poll), poll);
    logger.info(`channel ${root.id}: poll ${poll.id} started`);
    return poll;
  }
  const at = allPolls(root).find((x) => x.poll.id === c.id);
  if (!at) throw new Error("there is no such poll in this channel");
  const { poll, turn } = at;
  if ("close" in c) {
    if (poll.closedAt) throw new Error("that poll is closed");
    if (by.id !== YOU && by.id !== poll.by.id) throw new Error("only who asked, or the person, closes a poll");
    poll.closedAt = Date.now();
  } else poll.votes = voted(poll, by, c.picks).votes;
  // whoever asked need not vote themselves: they can with the poll
  const has = (id: string) => poll.votes.some((v) => v.id === id), agents = desks.votersIn(at.t).filter((id) => id !== poll.by.id), all = agents.length > 0 && agents.every(has);
  if (!poll.closedAt && all && has(YOU)) poll.closedAt = Date.now();
  chat.kit.touchTurn(at.t, turn); chat.kit.save(at.t);
  if (poll.closedAt) say(logger, at.t, by, `Poll #${poll.id} is closed. ${pollResult(poll)}.`);
  else if (all && !poll.told && poll.by.id !== YOU) { poll.told = true; say(logger, at.t, by, `Every agent has voted on poll #${poll.id}, the person not yet. ${pollResult(poll)}.`); }
  return poll;
}
/** The person asks, votes or closes. */
export function personsPoll(logger: Logger, thread: string, c: PollChange): Poll {
  chat.kit.load();
  const t = chat.kit.threads.get(thread);
  if (!t || !isChannel(t)) throw new Error("unknown channel");
  return changePoll(logger, t, c, { id: YOU, name: "You" });
}
