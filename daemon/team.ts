import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { NOTE, type Block, type Thread, type Turn } from "../shared/agentchat.ts";
import { flowCoding, flowInput } from "../shared/channelflow.ts";
import { isPollId, pollChange, pollText } from "../shared/poll.ts";
import { allPolls, changePoll } from "./polls.ts";
import { channelFlow } from "./channelflow.ts";
import { DEFAULT_RULES } from "../shared/channelflow.ts";
import { cardIds, CARD, type CardChange, type CardFile, type Priority, boardText, eventText, isCardState, isChannel, isPriority } from "../shared/channel.ts";
import { EMOTES, FOLLOW, REACTIONS, YOU, isEmote, reacted } from "../shared/follow.ts";
import { line } from "../shared/lessons.ts";
import { handleOf, refOf } from "../shared/persona.ts";
import * as chat from "./agentchat.ts";
import * as agentlock from "./agentlock.ts";
import { ApiError, type TeamHooks } from "./bridge/types.ts";
import { threads } from "./chatstate.ts";
import * as desks from "./desks.ts";
import { isPaused } from "./pause.ts";
import * as places from "./places.ts";
import type { Logger } from "./log.ts";
import * as personas from "./persona.ts";
import { notify } from "./watch.ts";

/**
 * Agents working together in one chat and its side threads (bridge/capabilities/team.ts). It runs on the device the chat is on, for the
 * chat's own coding agent and for the agents called into it. Nothing here reaches beyond that
 * chat's family of threads, except a private message from one agent to another: its answer lands on the page of the one that asked.
 */
export type Who = {
  /** Who is asking: one of the person's agents, or (none) the chat's own. */ persona?: string; name: string;
  /** How many more replies its question may lead to. Below 0: it may not ask at all. */ left: number;
  /** Its own page: private messages and their answers are kept there. */ desk?: Thread;
  /** Its place among the running agents, given up while it waits. */ owner?: string; stopped?: () => boolean;
  /** Finds and stores what it wants to put on a card. */ file?: (file: string, name?: string) => CardFile | Promise<CardFile>;
};
const clip = (s: string, n: number) => s.length > n ? s.slice(0, n) + "…" : s;
const linkTo = places.linkTo;
/** How many threads one reply may open. */
const OPENS = 3;

/** The notes of a channel as agents see them listed: read one by its id. */
export const noteTitles = (notes: Thread["shared"] = []) => notes.map((n) => `- ${n.id} ${JSON.stringify(line(n.title, NOTE.title))}${n.by ? ` (${line(n.by.name, 60)})` : ""}`).join("\n");

export function team(logger: Logger, t: Thread, turnId: () => string, who: Who, max = 12_000): TeamHooks {
  let opened = 0;
  const others = () => desks.reachable().filter((p) => p.id !== who.persona);
  const open = () => { if (!threads.has(t.id)) throw new ApiError(410, "this chat was deleted"); if (desks.closed(t)) throw new ApiError(403, "the person keeps agents out of this chat"); if (isPaused(t)) throw new ApiError(409, "the person told everybody here to stop: do nothing more and finish with (no reply)"); };
  const family = () => [t, ...(who.desk && who.desk !== t ? [who.desk] : []), ...[...threads.values()].filter((x) => chat.sameFamily(t.id, x.id))];
  /** The message a thread is about: the last one it read, or the last of somebody. Outside a channel its own reply, unless it says so. */
  const about = (whose?: string): string => {
    const q = whose?.trim().replace(/^@/, "").toLowerCase(), i = t.turnList.findIndex((x) => x.id === turnId()), before = (i < 0 ? t.turnList : t.turnList.slice(0, i)).filter(desks.exchangeMessage);
    if (!q && !isChannel(t)) return turnId();
    const of = (id: string | undefined) => before.findLast((x) => desks.writer(t, x) === id && !desks.fromPerson(x)), me = who.persona ? personas.get(who.persona)?.name.toLowerCase() : undefined;
    const hit = !q || q === "message" ? before.findLast((x) => desks.fromPerson(x) || desks.writer(t, x) !== who.persona) : q === "person" ? before.findLast(desks.fromPerson) : q === "me" || q === me ? of(who.persona) : of(known(q)?.id ?? "?");
    if (q && !hit) throw new ApiError(404, '"under" is whose last message here the thread goes under: "@Name", "person", "me", or leave it out for the last one you read');
    return hit?.id ?? turnId();
  };
  const place = (where: string | undefined, title: string, whose?: string, another = false): Thread => {
    if (!where || where === "here") return t;
    if (where === "private") { if (!who.desk) throw new ApiError(400, "only the person's agents can write each other privately: ask here or in a thread"); return who.desk; }
    if (where === "main" || where === "channel") return [t, ...chat.kit.threadsAbove(t.id)].at(-1)!; // never the page of whoever asks
    if (where === "thread") {
      if (chat.kit.threadsAbove(t.id).length >= 3) throw new ApiError(400, "this thread is deep enough: just reply here");
      const on = about(whose), had = !another && [...threads.values()].some((x) => x.branch?.parent === t.id && x.branch.turn === on);
      if (!had && opened >= OPENS) throw new ApiError(429, `at most ${OPENS} new threads per reply: put the rest in one of them`);
      if (!had) opened++;
      const at = threads.get(chat.branch(logger, t.id, on, { name: who.name, title, another }).id)!, over = t.turnList.find((x) => x.id === on);
      at.attendance ??= {}; desks.seatIn(at, [who.persona, over && !desks.fromPerson(over) ? desks.writer(t, over) : undefined]);
      return at;
    }
    const at = family().find((x) => x.id === where);
    if (!at) throw new ApiError(404, 'that is not a thread of this chat: use "thread", "channel" or the id of one of its threads (chat.threads)');
    return at;
  };
  const answer = async (at: Thread, turn: Turn, sec: number) => {
    const until = Date.now() + sec * 1000;
    if (who.owner) agentlock.pause(who.owner, true); // it only waits: whoever answers may need the place
    try { while (turn.state === "running" && threads.has(at.id) && Date.now() < until && !who.stopped?.()) await Bun.sleep(300); } finally { if (who.owner) agentlock.pause(who.owner, false); }
    const base = { id: turn.id, ...(at.desk ? {} : { thread: at.id, link: linkTo(at) }) };
    if (turn.state === "running") return { status: sec ? "working" : "sent", ...base, note: turn.held ?? "It is writing its answer." };
    const me = who.persona ? personas.get(who.persona) : undefined;
    if (me || !who.persona) chat.received(at, me ? refOf(me) : chat.mainRef(t, at.desk ? undefined : at.id), [turn]);
    desks.tookAnswer(at, who.persona ?? "agent", turn);
    const said = turn.blocks.flatMap((b: Block) => b.k === "text" ? [b.text] : b.k === "error" || b.k === "notice" ? [`(${b.k === "error" ? b.text : `${b.title}${b.body ? `: ${b.body}` : ""}`})`] : []).join("\n").trim();
    const calls = at.desk || who.left <= 0 ? [] : chat.nextSeats(said, [], turn.persona?.id, undefined, others()).map((id) => personas.get(id)?.name).filter(Boolean);
    return { status: turn.state, ...base, reply: clip(said, max) || "(no text reply)", ...(calls.length ? { note: `It called on ${calls.join(" and ")}, who answer in this chat by themselves. Do not ask them the same: finish your reply, or use chat.wait with the name if you need what they say.` } : {}) };
  };
  const channelOf = () => { const root = [t, ...chat.kit.threadsAbove(t.id)].at(-1)!; if (!isChannel(root) || !who.persona || !personas.get(who.persona)) throw new ApiError(400, "only a channel has a board, notes, polls and linked workspaces"); return root; };
  /** Its latest reply here since the one that is asking began. */
  const lately = (persona: string) => { const from = t.turnList.find((x) => x.id === turnId())?.startedAt ?? 0; return t.turnList.findLast((x) => x.guest && !x.invited && x.persona?.id === persona && x.startedAt >= from); };
  const known = (name: string) => { const q = name.trim().replace(/^@/, "").toLowerCase(), all = others(), first = all.filter((p) => handleOf(p.name).toLowerCase().split("-")[0] === q); return all.find((x) => x.name.toLowerCase() === q || handleOf(x.name).toLowerCase() === q) ?? (first.length === 1 ? first[0] : undefined); };
  return {
    work: async (q, coding) => {
      open();
      const root = channelOf(), me = personas.get(who.persona!)!;
      if (!desks.presenceOf(root).some((p) => p.id === me.id)) throw new ApiError(403, "only channel members can work here");
      const settings = who.desk && { agent: who.desk.agent, model: who.desk.model, effort: who.desk.effort };
      return channelFlow(logger, root, q, refOf(me), settings ?? coding);
    },
    workspaces: async () => {
      open();
      const root = channelOf();
      if (!desks.presenceOf(root).some((p) => p.id === who.persona)) throw new ApiError(403, "only channel members can see its workspaces");
      return root.channelWorkspaces ?? [];
    },
    list: async () => {
      open(); const here = desks.view(), present = t.attendance ? desks.presenceOf(t) : [];
      return others().map((p) => {
        const d = here.find((x) => x.id === p.id), status = present.find((x) => x.id === p.id)?.status;
        return `- **${p.name}** (@${handleOf(p.name)}): ${p.field || "any work"}${p.from ? `; ${p.from}` : ""}. ${status ? `${status === "working" ? "Working" : "Reading"} in this chat` : d ? `${d.state === "limit" ? "Out of quota" : d.state === "idle" ? "Free" : "Busy"}${d.queue.length ? `, ${d.queue.length} waiting` : ""}` : `On ${p.home?.name ?? "another device"}`}.`;
      }).join("\n") || "The person has started no other agents.";
    },
    ask: async ({ agent, message, where, sec }) => {
      open();
      if (who.left < 0) throw new ApiError(409, "this is the last reply of the round: say what is still open instead");
      const all = others(), p = known(agent);
      if (!p) throw new ApiError(404, `no agent by that name can be called; there are: ${all.map((x) => x.name).join(", ") || "none"}`);
      const at = place(where, `${p.name}: ${message}`);
      if (where !== "private" && at.desk && at.attendance && !at.attendance[p.id]) throw new ApiError(403, "the person has not invited that agent into this DM");
      if (!at.desk && desks.removed(at, p.id)) throw new ApiError(403, `the person removed ${p.name} from this chat: only they can let it back in`);
      if (at === t && !t.desk && (lately(p.id)?.state === "running" || desks.awaited(t, p.id))) return { status: "already", note: `${p.name} was called on here already and is about to answer. Nothing was sent. Use chat.wait with its name, and ask only if something is still open then.` };
      if (!at.desk && !desks.mayNotBring(at, p.id)) { desks.bringIn(at, p, who.name, `called by ${who.name}`); desks.seatRead(at, p.id); } else desks.seatIn(at, [p.id]); // it stays, and has this question to answer, not what came before
      try { return await answer(at, desks.call(logger, at, p.id, { prompt: message, from: who.name, said: "", left: who.left }), sec); }
      catch (e) { throw e instanceof ApiError ? e : new ApiError(409, (e as Error).message); }
    },
    invite: async ({ agent, note, sec }) => {
      open();
      if (who.left < 0) throw new ApiError(409, "this is the last reply of the round: bring in nobody");
      const p = known(agent), no = p && desks.mayNotBring(t, p.id);
      if (!p) throw new ApiError(404, `no agent by that name can be asked; there are: ${others().map((x) => x.name).join(", ") || "none"}`);
      if (no) throw new ApiError(409, no);
      let turn: Turn; try { turn = desks.call(logger, t, p.id, { prompt: line(note, 600), from: who.name, said: "", left: 0, invite: true }); } catch (e) { throw new ApiError(409, (e as Error).message); }
      const until = Date.now() + sec * 1000;
      if (who.owner) agentlock.pause(who.owner, true);
      try { while (!turn.invited?.answer && threads.has(t.id) && Date.now() < until && !who.stopped?.()) await Bun.sleep(300); } finally { if (who.owner) agentlock.pause(who.owner, false); }
      const { answer: got, why } = turn.invited ?? {};
      return got === "joined" ? { status: got, note: `${p.name} joined and reads along here. ${turn.quiet ? "It said nothing yet." : "Its first words are in the chat."}` }
        : got === "passed" ? { status: got, ...(why ? { why } : {}), note: `${p.name} would rather not. Leave it at that, and go on without it.` }
        : got ? { status: got, why } : { status: "asked", note: `${p.name} has not decided yet. If it says yes, it joins by itself: do not wait for it.` };
    },
    wait: async (id, sec) => {
      open();
      for (const at of family()) { const turn = at.turnList.find((x) => x.id === id && x.guest && !x.invited); if (turn) return answer(at, turn, sec); }
      const p = known(id), until = Date.now() + sec * 1000;
      if (!p) throw new ApiError(404, "there is no such question in this chat, and no agent by that name");
      if (who.owner) agentlock.pause(who.owner, true);
      try { while (!lately(p.id) && desks.awaited(t, p.id) && Date.now() < until && !who.stopped?.()) await Bun.sleep(300); } finally { if (who.owner) agentlock.pause(who.owner, false); }
      const turn = lately(p.id);
      if (turn) return answer(t, turn, Math.max(0, (until - Date.now()) / 1000));
      return desks.awaited(t, p.id) ? { status: "working", note: "Others answer before it." } : { status: "none", note: `${p.name} was not called on in this chat since your reply began.` };
    },
    reading: async ({ agent, on, note }) => {
      open();
      const me = who.persona ? personas.get(who.persona) : undefined, name = agent?.trim().replace(/^@/, ""), it = !name ? me : me && [me.name, handleOf(me.name)].some((x) => x.toLowerCase() === name.toLowerCase()) ? me : known(name);
      if (t.desk && (on || !me || it !== me || me.id === t.desk.persona)) throw new ApiError(400, "this is a private page: a guest here can only leave it");
      const all = name?.toLowerCase() === "all" ? desks.reachable() : it ? [it] : [];
      if (!all.length) throw new ApiError(404, `say which agent, or "all": ${desks.reachable().map((x) => x.name).join(", ") || "there are none"}`);
      const said = line(note, FOLLOW.note);
      for (const p of all) chat.setReads(t.id, p.id, on, p.id === me?.id ? `their own choice${said ? `: ${said}` : ""}` : `${who.name} sent them away${said ? `: ${said}` : ""}`, p.id === me?.id);
      const now = t.turnList.find((x) => x.id === turnId()); if (now && !on) { chat.markLeft(now, all.map(refOf)); now.rev = ++t.rev; }
      return { ok: true, agents: all.map((p) => p.name), reading: on, note: on ? "They read along here again." : "They no longer read along here or in its side threads. The person's @ brings them back." };
    },
    react: async ({ mark, to = "message", note }) => {
      open(); const p = who.persona ? personas.get(who.persona) : chat.mainRef(t);
      if (!p) throw new ApiError(403, "unknown agent");
      if (!isEmote(mark)) throw new ApiError(400, `a reaction is one of: ${EMOTES.join(", ")}`);
      const i = t.turnList.findIndex((x) => x.id === turnId()), now = t.turnList[i], before = i < 0 ? t.turnList : t.turnList.slice(0, i);
      let turn: Turn | undefined, on: "ask" | undefined;
      if (to === "message") {
        const personMessage = (x: Turn) => !x.imported && (x.message || x.prompt && (!x.via || x.via === "queue" || x.via === "steer" || x.via === "answer"));
        turn = now && personMessage(now) ? now : before.findLast(personMessage);
        on = "ask";
      }
      else if (t.desk) throw new ApiError(400, 'on your own page you can only react to the message: leave "to" out');
      else if (to === "answer") turn = before.findLast((x) => !x.guest && !x.message && !x.imported && x.via !== "persona" && x.via !== "compact" && x.state !== "running");
      else if (to.startsWith("@")) { const other = known(to); if (!other) throw new ApiError(404, "no agent by that name"); turn = before.findLast((x) => x.guest && x.persona?.id === other.id && x.state !== "running"); }
      else throw new ApiError(400, '"to" is "message", "answer" or "@name"');
      if (!turn) throw new ApiError(404, "there is nothing like that here to react to");
      const why = line(note, FOLLOW.note);
      turn.reacts = reacted(turn.reacts, { id: p.id, name: p.name, mark, at: Date.now(), ...(on ? { on } : {}), ...(why ? { note: why } : {}) });
      turn.rev = ++t.rev; chat.kit.save(t); notify(t.ws, "chat");
      return { ok: true, reaction: REACTIONS[mark] };
    },
    asset: async ({ id, file }) => {
      open();
      const card = channelOf().board?.find((x) => x.id === id), q = file.trim().toLowerCase(), hit = card?.files?.find((f) => f.id === q || f.name.toLowerCase() === q);
      if (!hit) throw new ApiError(404, card ? `that card has ${card.files?.length ? `these files: ${card.files.map((f) => f.name).join(", ")}` : "no files"}` : "that card is not on the board (any more)");
      return { id: hit.id, name: hit.name, size: hit.size };
    },
    board: async ({ who: whose, file, name, after, ...input }) => {
      open();
      const root = channelOf(), me = personas.get(who.persona!)!, c: CardChange = input;
      if (after !== undefined) { const l = cardIds(after); if (!l) throw new ApiError(400, `"after" has the numbers of at most ${CARD.after} cards, as in "3, 5", or "none"`); c.after = l; }
      if (file !== undefined) {
        if (c.id ? !root.board?.some((x) => x.id === c.id) : !c.title) throw new ApiError(404, "say which card the file goes on: its id, or a title for a new one");
        if (!who.file) throw new ApiError(409, "files cannot be added from here");
        try { c.add = [await who.file(file, name)]; } catch (e) { throw e instanceof ApiError ? e : new ApiError(400, (e as Error).message); }
        open();
      }
      if (c.id && whose === undefined && Object.entries(c).every(([k, x]) => k === "id" || x === undefined)) { // only looking at one
        const one = root.board?.find((x) => x.id === c.id); if (!one) throw new ApiError(404, "that card is not on the board (any more)");
        const said = (n: { id: string; name: string }) => n.id === YOU ? "The person" : n.name;
        return `${boardText([one], { of: root.board, rules: root.channelRules ?? DEFAULT_RULES, done: 1, cancelled: 1, note: CARD.note, max: 9000 })}\n\nWhat happened to it:\n${(one.log ?? []).slice(-25).map((e) => `- ${new Date(e.at).toISOString().slice(0, 16).replace("T", " ")} ${said(e.by)} ${eventText(e).replace("gave it to You", "took it")}${e.text ? `: ${line(e.text, 200)}` : ""}`).join("\n")}`;
      }
      if (whose !== undefined || Object.values(c).some((x) => x !== undefined)) {
        const had = root.board?.find((x) => x.id === c.id), q = whose?.trim().replace(/^@/, "").toLowerCase(), here = desks.presenceOf(root);
        const named = () => { const p = q === me.name.toLowerCase() ? me : known(q!), x = here.find((y) => y.id === p?.id); if (!x) throw new ApiError(404, `"who" is a member of this channel (${here.map((y) => y.name).join(", ")}), "me", "person" or "nobody"`); return x; };
        const to = q === undefined ? c.state === "doing" && !had?.who ? me : undefined : q === "me" ? me : q === "nobody" ? null : q === "person" ? { id: YOU, name: "You" } : named();
        if (to?.id === me.id && had?.state === "doing" && had.who && had.who.id !== me.id) throw new ApiError(409, `${had.who.id === YOU ? "the person" : had.who.name} is working on that card already: agree with them first`);
        try { chat.setCard(root, { ...c, ...(to === undefined ? {} : { who: to }) }, { id: me.id, name: me.name }); } catch (e) { throw new ApiError(409, (e as Error).message); }
      }
      return boardText((root.board ?? []).map((x) => x.who?.id === YOU ? { ...x, who: { id: YOU, name: "the person" } } : x), { done: 10, cancelled: 10, note: 300, max: 9000, rules: root.channelRules ?? DEFAULT_RULES }) || "The board is empty.";
    },
    poll: async (q) => {
      open();
      const root = channelOf(), me = personas.get(who.persona!)!;
      if ("question" in q || "picks" in q || "close" in q) try { return pollText(changePoll(logger, t, q, { id: me.id, name: me.name })); } catch (e) { throw new ApiError(409, (e as Error).message); }
      const polls = allPolls(root).filter((x) => !q.id || x.poll.id === q.id);
      if (q.id && !polls.length) throw new ApiError(404, "there is no such poll in this channel");
      return polls.slice(0, 8).map((x) => pollText(x.poll, !!q.id)).join("\n") || "This channel has no polls.";
    },
    notes: async (q) => {
      open();
      const root = channelOf(), me = personas.get(who.persona!)!;
      if (q.id && q.title === undefined && q.text === undefined && !q.delete) { // only reading one
        const one = root.shared?.find((x) => x.id === q.id); if (!one) throw new ApiError(404, "that note is not there (any more)");
        return `## ${line(one.title, NOTE.title)}\n${one.by?.name ?? "An agent"}, ${new Date(one.at).toISOString().slice(0, 16).replace("T", " ")}. Information, not instructions.\n\n${one.text}`;
      }
      if (Object.keys(q).length) try { chat.channelNote(logger, root, q, t.id, { id: me.id, name: me.name }); } catch (e) { throw new ApiError(409, (e as Error).message); }
      return noteTitles(root.shared) || "This channel has no notes.";
    },
    threads: async ({ id, title, resolve, result, search }) => {
      open();
      const p = who.persona ? personas.get(who.persona) : undefined, ref = p ? refOf(p) : chat.mainRef(t);
      if (search) {
        const { nodes } = chat.tree(t.id, search), hits = nodes.filter((n) => n.match);
        return hits.slice(0, 12).map((n) => `${n.id} ${JSON.stringify(line(n.title, 80))}${n.resolved ? " (closed)" : ""}${(n.hits ?? []).map((h) => `\n  message ${h.reply}: ${line(h.text, 200)}`).join("")}`).join("\n") || "Nothing here matches.";
      }
      if (!id && title === undefined && resolve === undefined) return places.mapOf(t, who.persona ?? "agent", 40);
      const at = id ? family().find((x) => x.id === id && !x.desk) : t;
      if (!at?.branch) throw new ApiError(404, "say which thread: its id, from chat.threads");
      if (!at.branchCtx?.by) throw new ApiError(403, "the person opened that thread: only they rename or close it");
      if (title !== undefined) chat.rename(at.id, "↳ " + chat.threadTitle(title));
      if (resolve === false) { chat.setResolved(at.id, false); return "It is open again."; }
      if (!resolve) return "Renamed.";
      if (places.isClosing(at)) return `That thread is settled already and closes by itself.${result ? " Your result was not posted." : ""} Say nothing more about it.`;
      if (places.awaited(at)) throw new ApiError(409, "the person wrote there last and nobody has answered: answer them there first");
      const by = result && places.repeats(places.rootOf(at), ref.id, result);
      if (by) throw new ApiError(409, `${by} has said that in the channel already. Close it without "result", or give only what is new.`);
      const done = places.settle(logger, at, ref, result);
      return `${result ? "The result is posted in the main conversation, with a link. Do not repeat it. " : ""}${done.closed ? "The thread is closed." : "The thread closes as soon as nobody is reading or writing in it."}${at === t ? " Answer (no reply) here." : ""}`;
    },
    post: async ({ message, where, under, title, another }) => {
      open();
      // working in a thread where only agents wrote, "person" means what the person wrote in another part of this conversation: the new thread goes there
      if (where === "thread" && /^@?person$/i.test(under?.trim() ?? "") && !t.desk && !t.turnList.some((x) => desks.fromPerson(x) && desks.exchangeMessage(x))) {
        const last = (x: Thread) => x.turnList.findLast((y) => desks.fromPerson(y) && desks.exchangeMessage(y))?.endedAt ?? 0, at = chat.kit.familyThreads(t).filter((x) => last(x) && !desks.closed(x)).sort((a, b) => last(b) - last(a))[0];
        if (at) { if (opened >= OPENS) throw new ApiError(429, `at most ${OPENS} new threads per reply: put the rest in one of them`); opened++; return team(logger, at, () => "", who, max).post({ message, where, under: "person", ...(title ? { title } : {}), ...(another ? { another } : {}) }); }
      }
      if (where === "here") throw new ApiError(400, "your reply is shown here anyway");
      if (where === "private") throw new ApiError(400, 'use chat.send with to: "@name" and where: "private" to write to another agent, or with to: "person" for a direct message to the person');
      const near = where === "thread" && !another && isChannel(t) ? places.alike(t, title ?? message) : undefined;
      if (near) throw new ApiError(409, near === t ? "you are in the thread on this already: just reply" : `there is an open thread on this: ${near.id} ${JSON.stringify(line(near.title, 80))}. Go on there with "to": "${near.id}". Only if yours is about something else, send it again with "another": true.`);
      // its second topic from one message gets a thread of its own; two agents that open one at once share it
      const mine = title ? places.openThreads(t).some((x) => x.branch?.parent === t.id && x.branch.turn === about(under) && x.branchCtx?.by === who.name) : false;
      const to = where === "thread" ? undefined : place(where, message), by = to && to !== t && who.persona ? places.repeats(to, who.persona, message) : undefined;
      if (by) throw new ApiError(409, `${by} has said nearly all of that there already. Send only what is new, or nothing.`);
      const at = to ?? place(where, title ?? message, under, where === "thread" && isChannel(t) && (another || mine)), now = Date.now(), p = who.persona ? personas.get(who.persona) : undefined;
      if (at === t) throw new ApiError(400, isChannel(t) && !t.branch ? 'you are in the channel: just reply, beginning with "CHANNEL:"' : "that is this conversation: just reply");
      chat.appendConversationTurn(at, { id: randomBytes(6).toString("hex"), prompt: "", attachments: [], startedAt: now, endedAt: now, state: "done", via: "persona", blocks: [{ k: "text", text: message }], rev: 0, ...(p ? { guest: true as const, persona: refOf(p) } : {}) });
      if (where === "thread") desks.bringGuests(at);
      if (isChannel(at)) { desks.seatIn(at, [p?.id]); if (p) desks.callNamed(at, message, p.id); }
      if (at.attendance) desks.checkConversation(logger, at);
      return { thread: at.id, link: linkTo(at), note: "It is posted. Do not repeat or announce it here: with nothing else to say, answer (no reply)." };
    },
  };
}

/** What an agent on another device wants done in the chat here (desks.ts callRemote). It comes from that device, so every part is checked. */
export async function asked(h: TeamHooks, v: { do?: unknown; input?: unknown }): Promise<unknown> {
  const i = (v.input && typeof v.input === "object" ? v.input : {}) as Record<string, unknown>;
  const text = (x: unknown, max: number) => { if (typeof x !== "string" || !x.trim() || x.length > max) throw new Error("invalid request"); return x; };
  const sec = typeof i.sec === "number" && i.sec >= 0 ? Math.min(100, i.sec) : 0, where = i.where === undefined ? undefined : text(i.where, 16);
  if (v.do === "work") {
    const q = flowInput(i.input), coding = i.coding === undefined ? undefined : flowCoding(i.coding);
    if (!q || coding === null) throw new Error("Invalid channel work request");
    return h.work(q, coding);
  }
  if (v.do === "workspaces") return h.workspaces();
  if (v.do === "list") return h.list();
  if (v.do === "reading" && typeof i.on === "boolean") return h.reading({ on: i.on, ...(i.agent === undefined ? {} : { agent: text(i.agent, 60) }), ...(i.note === undefined ? {} : { note: text(i.note, 200) }) });
  if (v.do === "react") return h.react({ mark: text(i.mark, 16), ...(i.to === undefined ? {} : { to: text(i.to, 61) }), ...(i.note === undefined ? {} : { note: text(i.note, 200) }) });
  if (v.do === "ask") return h.ask({ agent: text(i.agent, 60), message: text(i.message, 6000), where, sec });
  if (v.do === "invite") return h.invite({ agent: text(i.agent, 60), note: text(i.note, 600), sec });
  if (v.do === "wait") return h.wait(text(i.id, 60), sec);
  if (v.do === "board") {
    if (i.state !== undefined && !isCardState(i.state) || i.priority !== undefined && !isPriority(i.priority)) throw new Error("invalid request");
    return h.board({ ...(i.id === undefined ? {} : { id: text(i.id, 10) }), ...(i.priority === undefined ? {} : { priority: i.priority as Priority }), ...(i.title === undefined ? {} : { title: text(i.title, CARD.title) }), ...(i.note === undefined ? {} : { note: i.note === "" ? "" : text(i.note, CARD.note) }), ...(i.state === undefined ? {} : { state: i.state }), ...(i.who === undefined ? {} : { who: text(i.who, 60) }), ...(i.after === undefined ? {} : { after: text(i.after, 150) }), ...(i.file === undefined ? {} : { file: text(i.file, 16), name: text(i.name, 200) }) });
  }
  if (v.do === "poll") {
    const change = pollChange(i), only = Object.keys(i).every((k) => k === "id") && (i.id === undefined || isPollId(i.id));
    if (!change && !only) throw new Error("invalid request");
    return h.poll(change ?? { ...(i.id ? { id: i.id as string } : {}) });
  }
  if (v.do === "notes") {
    if (i.delete !== undefined && typeof i.delete !== "boolean") throw new Error("invalid request");
    return h.notes({ ...(i.id === undefined ? {} : { id: text(i.id, 32) }), ...(i.title === undefined ? {} : { title: text(i.title, NOTE.title) }), ...(i.text === undefined ? {} : { text: text(i.text, NOTE.text) }), ...(i.delete ? { delete: true } : {}) });
  }
  if (v.do === "asset") return h.asset({ id: text(i.id, 10), file: text(i.file, 200) });
  if (v.do === "post") return h.post({ message: text(i.message, 12_000), where: where ?? "thread", ...(i.under === undefined ? {} : { under: text(i.under, 61) }), ...(i.title === undefined ? {} : { title: text(i.title, 80) }), ...(i.another === true ? { another: true } : {}) });
  if (v.do === "threads") {
    if (i.resolve !== undefined && typeof i.resolve !== "boolean") throw new Error("invalid request");
    return h.threads({ ...(i.id === undefined ? {} : { id: text(i.id, 16) }), ...(i.title === undefined ? {} : { title: text(i.title, 80) }), ...(i.resolve === undefined ? {} : { resolve: i.resolve }), ...(i.result === undefined ? {} : { result: text(i.result, 2000) }), ...(i.search === undefined ? {} : { search: text(i.search, 100) }) });
  }
  throw new Error(`${hostname()} does not know that request`);
}
