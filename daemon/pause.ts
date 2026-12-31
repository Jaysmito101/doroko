import type { Thread } from "../shared/agentchat.ts";
import { isChannel } from "../shared/channel.ts";
import { YOU } from "../shared/follow.ts";
import * as chat from "./agentchat.ts";
import { channelFlow } from "./channelflow.ts";
import * as desks from "./desks.ts";
import type { Logger } from "./log.ts";

/**
 * The person tells everybody in a channel to stop or to wait. An agent hears a message only when it reads it, and reading is what they were told to stop:
 * so Doroko does it. Every reply and reading under way ends, in the threads too, and nobody starts until the person writes again. "Stop" also ends the
 * workers on the cards; "wait" lets them finish.
 */
const LEAD = /^(?:(?:ok(?:ay)?|please|pls|hey|guys|everyone|everybody|all|now|just|no)[\s,.!:]+)*/i;
const REST = /^(?:all|of|you|it|this|that|everyone|everybody|every\w*|any\w*|noth\w*|work|working|talking|chatting|posting|please|pls|now|for|me|here|there|right|at|a|the|moment|minute|sec\w*|bit|on|until|till|i|im|am|say|tell|come|back|so|yet|more|and|wait|stop|guys|immediately|else|agents?)$/;
export function saysStop(text: string): "stop" | "wait" | undefined {
  const s = text.trim().toLowerCase().replace(/[’']/g, ""), rest = s.replace(LEAD, "");
  if (!rest || s.length > 90 || /[?@#/]/.test(s)) return;
  const m = /^(stop|halt|freeze|cease|pause|wait|hold|(?:dont|do not|dnt) (?:do|start|touch|continue|say|write|post))\b/.exec(rest);
  if (!m || !(rest.slice(m[0].length).match(/[\p{L}\p{N}]+/gu) ?? []).every((w) => REST.test(w))) return;
  if (/^(?:dont|do not|dnt)/.test(m[0])) return /\b(?:any|noth|every|more|it|this|that)/.test(rest.slice(m[0].length)) ? "stop" : undefined;
  return /^(?:pause|wait|hold)$/.test(m[0]) && !/\bstop\b/.test(rest) ? "wait" : "stop";
}
const root = (t: Thread) => chat.kit.familyThreads(t)[0]!;
export const isPaused = (t: Thread) => isChannel(t) && !!root(t).paused;
export function pause(logger: Logger, t: Thread, how: "stop" | "wait") {
  const top = root(t);
  top.paused = true;
  for (const x of chat.kit.familyThreads(top)) desks.stopIn(logger, x.id);
  if (how === "stop") for (const c of top.board ?? []) if (c.flow?.active) channelFlow(logger, top, { action: "stop", card: c.id }, { id: YOU, name: "You" }).catch((e) => logger.warn(`channel ${top.id}: the worker of card ${c.id} was not stopped: ${(e as Error).message}`));
  logger.info(`channel ${top.id}: paused by the person (${how})`);
  top.rev++; chat.kit.save(top);
}
export function resume(logger: Logger, t: Thread) {
  const top = root(t); if (!top.paused) return;
  delete top.paused; top.rev++; chat.kit.save(top); logger.info(`channel ${top.id}: goes on`);
}
