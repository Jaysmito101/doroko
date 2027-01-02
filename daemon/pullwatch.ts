import type { Thread } from "../shared/agentchat.ts";
import { type Card, isChannel } from "../shared/channel.ts";
import { type Actor, type PullNews, openPull, pullNews } from "../shared/channelflow.ts";
import { YOU } from "../shared/follow.ts";
import { asksText, change } from "./channelflow.ts";
import { workspaceCall } from "./channelrunner.ts";
import { threads } from "./chatstate.ts";
import { ROUNDS, hand } from "./handoff.ts";
import type { Logger } from "./log.ts";
import { isPaused } from "./pause.ts";
import { agentPolicy, ownerPolicy } from "./policy.ts";

/** Cards whose pull request is open: what people say there, and what gets in its way, comes back to whoever has the card (cardreview.ts reads it). */
const GITHUB: Actor = { id: "github", name: "GitHub" }, /** GitHub is asked this often. */ EVERY = 12 * 60_000;
const next = new Map<string, number>(), busy = new Set<string>();

export function watchPulls(logger: Logger, now = Date.now()) {
  if (!agentPolicy().enabled || ownerPolicy().readOnly) return;
  for (const t of threads.values()) if (isChannel(t) && !t.branch && !isPaused(t)) for (const c of t.board ?? []) {
    const pull = c.state === "review" ? openPull(c.flow) : undefined, id = t.id + ":" + c.id;
    if (!pull) { next.delete(id); continue; }
    if (busy.has(id) || (next.get(id) ?? 0) > now) continue;
    const latest = c.flow!.revisions!.at(-1)!, rules = t.channelRules;
    busy.add(id); next.set(id, now + (pull.end ? 3 * EVERY : EVERY));
    void workspaceCall<unknown>(logger, latest.dev, { do: "pull", run: latest.run, ...(pull.token ? { ack: pull.token } : {}), ...(rules?.bots ? { bots: true } : {}), ...(rules?.team ? { team: true } : {}) })
      .then((v) => {
        const r = pullNews(v), card = t.board?.find((x) => x.id === c.id); // an edit meanwhile replaces the card
        if (r.looking) next.set(id, Date.now() + 15_000);
        if (card?.state === "review" && openPull(card.flow) && card.flow!.revisions!.at(-1)!.no === latest.no) took(logger, t, card, r);
      })
      .catch((e: Error) => { next.set(id, Date.now() + 5 * 60_000); logger.warn(`channel ${t.id}: pull request of card ${c.id}: ${e.message}`); }).finally(() => busy.delete(id));
  }
}
/** What is new on GitHub changes the card, and calls whoever has it once for all of it. */
export function took(logger: Logger, t: Thread, c: Card, r: PullNews) {
  const flow = c.flow!, pull = flow.pr!, latest = flow.revisions!.at(-1)!, name = `pull request #${pull.number}`;
  if (r.state === "merged") { pull.end = "merged"; delete pull.why; delete flow.asks; c.state = "done"; change(t, c, GITHUB, `merged ${name}`, pull.url); return; }
  if (r.state === "closed") { if (pull.end !== "closed") { pull.end = "closed"; delete pull.why; change(t, c, GITHUB, `closed ${name}`, "It was not merged"); } return; }
  if (r.state === "open" && pull.end) { delete pull.end; change(t, c, GITHUB, `opened ${name} again`); }
  if (pull.why !== r.why && !(r.looking && !r.why)) { if (r.why) pull.why = r.why; else delete pull.why; change(t, c, GITHUB); }
  const clash = r.conflicts?.length && flow.clash?.no !== latest.no ? r.conflicts : undefined, asks = r.asks && r.asks.token !== pull.token ? r.asks : undefined;
  if (asks) { pull.token = asks.token; if (r.held) pull.held = (pull.held ?? 0) + r.held; }
  if (!clash && !asks?.list.length) { if (asks) change(t, c, GITHUB, r.held ? `has ${r.held === 1 ? "a comment" : r.held + " comments"} by others that ${r.held === 1 ? "was" : "were"} left out` : undefined); return; }
  if (clash) { flow.clash = { no: latest.no, files: clash }; change(t, c, GITHUB, `cannot merge ${name}: it clashes with newer changes`, clash.join(", ")); }
  if (asks?.list.length) { flow.asks = { ...asks, no: latest.no }; change(t, c, GITHUB, `has ${asks.list.length === 1 ? "a comment" : asks.list.length + " comments"} on ${name}`, asks.list.map((a) => a.by).filter((x, i, l) => l.indexOf(x) === i).join(", ")); }
  pull.round = (pull.round ?? 0) + 1; delete flow.nudged; c.state = "doing"; change(t, c, GITHUB);
  const who = c.who && c.who.id !== YOU ? c.who : latest.by;
  const said = [`#${c.id} "${c.title}", ${name} (${pull.url}):`, ...(clash ? [`It clashes with newer changes on GitHub in ${clash.slice(0, 20).join(", ")}. The next worker finds both in its copy, with the conflicts marked.`] : []), ...(flow.asks ? [asksText(flow.asks.list)] : [])].join("\n\n");
  hand(logger, t, c, who, "Doroko", said + "\n\n" + (pull.round > ROUNDS
    ? `[This is round ${pull.round} on GitHub, so start nothing. Tell the person in one or two lines what is still asked for and what they have to decide, beginning with "CHANNEL:".]`
    : `[Put it right with work.start {"card": "${c.id}", "task"}. The worker gets all of this by itself: say only what you want to add, and what you would not do and why. It is pushed to the same pull request once it is approved, and Doroko answers the comments there; do not write on GitHub yourself. If nothing has to change, set the card to done: it goes back to waiting for the merge.]`));
}
