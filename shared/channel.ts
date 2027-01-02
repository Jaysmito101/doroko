import { type CardFlow, type Next, type Rules, DEFAULT_RULES, nextStep, stuck } from "./channelflow.ts";
import type { CarryLook } from "./carry.ts";
import { YOU } from "./follow.ts";

/**
 * A channel is a conversation without a coding agent of its own: the person and the agents they invited. It is a thread like any other
 * (daemon/agentchat.ts) in a pseudo workspace, kept on one device; its members may live on others. Only members read and post there.
 */
export const CHANNEL_WS = "doroko-channels";
/** What stands in its `agent` field: no connector has this id, so nothing can be started for it. */
export const CHANNEL_AGENT = "channel";
export const CHANNEL = { name: 40, topic: 250, members: 30, workspaces: 12, role: 60 } as const;

/** Only ids select a workspace. The labels also let a person recognise it while its device is offline. */
export type ChannelWorkspace = { dev: string; ws: string; device: string; name: string; role?: string; /** Workers change the folder itself, not a copy for each card (daemon/cardtrees.ts). */ direct?: true };
export type WorkspaceInfo = { repo: boolean; keys: string[]; commits: string[]; branch: string; changes: number; busy: boolean; /** It has Git submodules: cards get no branch of their own. */ modules?: true };
/** Never send remote URLs, paths or credentials to the other device. */
export const workspaceInfo = ({ repo, remotes, commits, branch, changes, busy, modules }: CarryLook): WorkspaceInfo =>
  ({ repo, keys: remotes.map((r) => r.key), commits, branch, changes, busy, ...(modules ? { modules } : {}) });
/** Pairwise evidence only. A fork can share history without sharing a remote. */
export function repoMatch(a?: WorkspaceInfo, b?: WorkspaceInfo) {
  if (!a?.repo || !b?.repo) return;
  if (a.keys.some((key) => b.keys.includes(key))) return "shared remote";
  const commits = new Set(a.commits);
  if (b.commits.some((id) => commits.has(id))) return "shared history";
}

export const isChannel = (t: { ws: string }) => t.ws === CHANNEL_WS;
/** "Release  Plans!" -> "release-plans". Empty when nothing usable is left. */
export const channelName = (s: string): string =>
  s.normalize("NFC").toLowerCase().replace(/[\s.,/\\]+/g, "-").replace(/[^\p{L}\p{M}\p{N}_-]/gu, "").replace(/-{2,}/g, "-").slice(0, CHANNEL.name).replace(/^-+|-+$/g, "");

/**
 * Its board: cards in five columns, kept with the channel (never with a side thread). The person and every member add, take and move
 * them; only the person deletes one.
 */
export const CARD_STATES = { todo: "To do", doing: "Doing", review: "Review", done: "Done", cancelled: "Cancelled" } as const;
export type CardState = keyof typeof CARD_STATES;
export const PRIORITIES = { urgent: "Urgent", high: "High", medium: "Medium", low: "Low" } as const;
export type Priority = keyof typeof PRIORITIES;
/** A picture, video or document on a card, kept on the channel's device like the media of a reply (chat.media serves it). */
export type CardFile = { id: string; kind: "image" | "video" | "document"; name: string; mime: string; size: number };
export type Card = { flow?: CardFlow; /** A number, counted up in its channel. */ id: string; title: string; priority?: Priority; note?: string; /** The cards that have to be finished before work on it starts. */ after?: string[]; files?: CardFile[]; state: CardState; /** Whose it is: an agent, or the person (YOU). */ who?: { id: string; name: string }; /** When it last changed. */ at: number; /** Who did what, oldest first. Kept on the device; read with channel.history. */ log?: CardEvent[]; /** Only as it is sent around. */ next?: Next & { stuck?: true } };
/** `text`: the title or note as it was written then, shortened. */
export type CardEvent = { at: number; by: { id: string; name: string }; what: string; text?: string };
export type CardChange = { /** Leave out for a new card. */ id?: string; title?: string; /** Empty: none. */ note?: string; state?: CardState; /** null: none. */ priority?: Priority | null; /** All the cards it waits for; empty: none. */ after?: string[]; /** null: nobody. */ who?: { id: string; name: string } | null; add?: CardFile[]; /** Files to take off it, by id. */ drop?: string[]; remove?: true };
export const CARD = { title: 140, note: 1000, max: 100, files: 10, after: 10, history: 60, /** One file (the limit of chat media). */ fileBytes: 24 * 1024 * 1024, /** Every file of a board. */ bytes: 500 * 1024 * 1024 } as const;
/** "3, #5" as an agent writes it; "none" is an empty list. Null when it is neither. */
export function cardIds(s: string): string[] | null {
  const l = /^\s*none\s*$/i.test(s) ? [] : s.split(/[\s,]+/).filter(Boolean).map((x) => x.replace(/^#/, ""));
  return l.every((x) => /^[1-9]\d{0,8}$/.test(x)) && (l.length || /none/i.test(s)) && l.length <= CARD.after ? [...new Set(l)] : null;
}
/** Every card that waits for this one, also by way of others. */
export function needing(board: Card[], id: string): Set<string> {
  const out = new Set<string>();
  for (const at = [id]; at.length;) { const x = at.pop()!; for (const c of board) if (c.after?.includes(x) && !out.has(c.id)) { out.add(c.id); at.push(c.id); } }
  return out;
}
export const isPriority = (x: unknown): x is Priority => typeof x === "string" && Object.hasOwn(PRIORITIES, x);
/** Urgent first, then as they were made; terminal cards by when they were closed. */
export function inColumn(board: Card[], s: CardState): Card[] {
  const order = Object.keys(PRIORITIES), rank = (c: Card) => c.priority ? order.indexOf(c.priority) : order.length;
  return board.filter((c) => c.state === s).sort((a, b) => s === "done" || s === "cancelled" ? b.at - a.at : rank(a) - rank(b));
}
export const isCardState = (x: unknown): x is CardState => typeof x === "string" && Object.hasOwn(CARD_STATES, x);
export const openCardCount = (board: Card[]) => board.filter((c) => c.state !== "done" && c.state !== "cancelled").length;
/** Done keeps its established quick move from Review. Cancellation is always an explicit action. */
export const quickMoveState = (s: CardState): CardState | undefined => s === "todo" ? "doing" : s === "doing" ? "review" : s === "review" ? "done" : undefined;

/** What a change did, in words that follow a name. */
function eventsOf(was: Card | undefined, now: Card): { what: string; text?: string }[] {
  const out: { what: string; text?: string }[] = [], cut = (s: string) => s.length > 200 ? s.slice(0, 200) + "…" : s;
  if (!was) out.push({ what: `added it to ${CARD_STATES[now.state]}`, text: now.title });
  else {
    if (now.title !== was.title) out.push({ what: "renamed it", text: now.title });
    if (now.state !== was.state) out.push({ what: `moved it from ${CARD_STATES[was.state]} to ${CARD_STATES[now.state]}` });
  }
  if (now.who?.id !== was?.who?.id) out.push({ what: now.who ? `gave it to ${now.who.name}` : `took it from ${was!.who!.name}` });
  if (now.priority !== was?.priority) out.push({ what: now.priority ? `set the priority to ${PRIORITIES[now.priority]}` : "took off the priority" });
  if (now.note !== was?.note) out.push(now.note ? { what: was?.note ? "changed the note" : "wrote a note", text: cut(now.note) } : { what: "cleared the note" });
  const waited = was?.after ?? [], waits = now.after ?? [], ids = (l: string[]) => l.map((x) => "#" + x).join(", ");
  if (ids(waited) !== ids(waits)) out.push(waits.length ? { what: `made it wait for ${ids(waits)}` } : { what: `took off that it waits for ${ids(waited)}` });
  const had = was?.files ?? [], has = now.files ?? [], names = (l: CardFile[]) => l.map((f) => f.name).join(", ");
  const more = has.filter((f) => !had.some((x) => x.id === f.id)), less = had.filter((f) => !has.some((x) => x.id === f.id));
  if (more.length) out.push({ what: "attached", text: cut(names(more)) });
  if (less.length) out.push({ what: "removed", text: cut(names(less)) });
  return out;
}
/** An event as a line: "Annika took it", when somebody gave it to themselves. */
export const eventText = (e: CardEvent) => e.what === `gave it to ${e.by.name}` ? "took it" : e.by.id !== YOU && e.what === "gave it to You" ? "gave it to you" : e.what;
/** The board as it is sent around: without what is only read card by card. */
export const boardView = (board: Card[], rules: Rules = DEFAULT_RULES): Card[] => board.map((card) => {
  const { log: _log, flow, ...c } = card, next = nextStep(card, rules, board);
  return { ...c, ...(flow ? { flow: { active: flow.active, revisions: flow.revisions?.slice(-1), ...(flow.pr ? { pr: flow.pr } : {}), ...(flow.left ? { left: flow.left } : {}) } } : {}), ...(next ? { next: { ...next, ...(stuck(card, next) ? { stuck: true as const } : {}) } } : {}) };
});
/** Until 0.5.57 each workspace said whether its cards become pull requests; now the board does. Where only some did, cards are merged here: that publishes nothing. */
export function finishOnBoard(t: { channelWorkspaces?: ChannelWorkspace[]; channelRules?: Rules }): boolean {
  const links = (t.channelWorkspaces ?? []) as (ChannelWorkspace & { pr?: true })[];
  if (!links.some((w) => w.pr)) return false;
  if (links.every((w) => w.pr || w.direct)) t.channelRules = { ...(t.channelRules ?? DEFAULT_RULES), finish: "pr" };
  for (const w of links) delete w.pr;
  return true;
}
/** Boards of 0.5.46 and before had a QA column, testers and their verdicts. True when something was changed. */
export function withoutQA(t: { board?: Card[]; channelRules?: Rules }): boolean {
  let did = false;
  const r = t.channelRules as (Rules & { qa?: number; testers?: string[] }) | undefined;
  if (r && ("qa" in r || "testers" in r)) { delete r.qa; delete r.testers; did = true; }
  for (const c of t.board ?? []) {
    if ((c.state as string) === "qa") { c.state = "review"; did = true; }
    const f = c.flow as (CardFlow & { qaRuns?: unknown; active?: { qa?: number } }) | undefined;
    if (!f) continue;
    if (f.qaRuns) { delete f.qaRuns; did = true; }
    if (f.active && "qa" in f.active) { delete f.active.qa; did = true; }
    if (f.asked?.who.some((x) => typeof x === "string")) { delete f.asked; did = true; }
    for (const x of Object.values(f.reviews ?? {})) {
      const l = x.decisions as (typeof x.decisions[number] & { kind?: string })[];
      if (l.some((d) => d.kind)) { x.decisions = l.filter((d) => d.kind !== "qa").map(({ kind: _kind, ...d }) => d); did = true; }
    }
  }
  return did;
}
/** The board after one change. On a full one, the card finished longest ago makes room for a new one. */
export function changeBoard(board: Card[], c: CardChange, by: CardEvent["by"], at: number, newId: string): Card[] {
  const had = c.id ? board.find((x) => x.id === c.id) : undefined, title = c.title?.replace(/\s+/g, " ").trim(), note = c.note?.trim();
  if (c.id && !had) throw new Error("that card is not on the board (any more)");
  if (had?.state === "cancelled" && (c.remove || c.state !== undefined && c.state !== "cancelled" || c.who !== undefined && c.who?.id !== had.who?.id)) throw new Error("Cancelled cards stay closed: their status and assignee cannot change, and they cannot be deleted");
  if (c.remove) { if (!had) throw new Error("say which card"); return board.filter((x) => x !== had).map((x) => { if (!x.after?.includes(had.id)) return x; const { after, ...rest } = x, left = after.filter((y) => y !== had.id); return left.length ? { ...rest, after: left } : rest; }); }
  if (!had && !title || c.title !== undefined && !title) throw new Error("a card needs a title");
  if (!had && c.state === "cancelled") throw new Error("Add the card first, then cancel it");
  if (had?.state === "done" && c.state === "cancelled") throw new Error("A done card cannot be cancelled");
  if (c.state === "cancelled" && c.who !== undefined && c.who?.id !== had?.who?.id) throw new Error("Cancelling a card does not change its assignee");
  const after = c.after ? [...new Set(c.after)].sort((a, b) => Number(a) - Number(b)) : had?.after ?? [];
  if (c.after) {
    if (after.length > CARD.after) throw new Error(`a card waits for at most ${CARD.after} others`);
    const unknown = after.find((x) => !had?.after?.includes(x) && !board.some((y) => y.id === x)), circle = had && needing(board, had.id);
    if (unknown) throw new Error(`#${unknown} is not on the board`);
    if (had && after.includes(had.id)) throw new Error("a card cannot wait for itself");
    const round = after.find((x) => circle?.has(x));
    if (round) throw new Error(`#${round} waits for #${had!.id} already: they would wait for each other forever`);
  }
  const { after: _after, note: oldNote, who: oldWho, files: oldFiles, priority: oldPriority, ...rest } = had ?? { id: newId, title: "", state: "todo" as const, at } as Card, who = c.who === undefined ? oldWho : c.who, text = note ?? oldNote, priority = c.priority === undefined ? oldPriority : c.priority;
  const files = [...(oldFiles ?? []).filter((f) => !c.drop?.includes(f.id) && !c.add?.some((x) => x.id === f.id)), ...(c.add ?? [])];
  if (c.add?.length && files.length > CARD.files) throw new Error(`a card holds at most ${CARD.files} files`);
  const card: Card = { ...rest, at, ...(title ? { title } : {}), ...(c.state ? { state: c.state } : {}), ...(priority ? { priority } : {}), ...(text ? { note: text } : {}), ...(after.length ? { after } : {}), ...(who ? { who: { id: who.id, name: who.name } } : {}), ...(files.length ? { files } : {}) };
  const did = eventsOf(had, card).map((x) => ({ at, by: { id: by.id, name: by.name }, ...x }));
  if (had && !did.length) return board; // nothing changed
  const log = [...(had?.log ?? []), ...did];
  card.log = log.length > CARD.history ? [log[0]!, ...log.slice(1 - CARD.history)] : log; // who made it always stays
  const fits = (l: Card[]) => { if (c.add?.length && l.reduce((n, x) => n + (x.files ?? []).reduce((m, f) => m + f.size, 0), 0) > CARD.bytes) throw new Error(`the files of a board may take ${CARD.bytes / 1048576} MB: delete some first`); return l; };
  if (had) return fits(board.map((x) => x === had ? card : x));
  if (openCardCount(board) + (card.state === "done" || card.state === "cancelled" ? 0 : 1) > CARD.max) throw new Error(`the board is full (${CARD.max} open cards): finish or cancel some first`);
  if (board.length < CARD.max) return fits([...board, card]);
  const oldest = board.filter((x) => x.state === "done").sort((a, b) => a.at - b.at)[0];
  return fits(oldest ? [...board.filter((x) => x !== oldest), card] : [...board, card]);
}
/** The board as agents read it: open cards first, then what was finished last. */
export function boardText(board: Card[], o: { done: number; cancelled?: number; note: number; max: number; /** With these, what each waits for. */ rules?: Rules; /** All cards, when only some are shown. */ of?: Card[] }): string {
  const cut = (s: string, n: number) => s.length > n ? s.slice(0, n) + "…" : s;
  const cards = [...inColumn(board, "doing"), ...inColumn(board, "review"), ...inColumn(board, "todo"), ...inColumn(board, "done").slice(0, o.done), ...inColumn(board, "cancelled").slice(0, o.cancelled ?? 0)], lines: string[] = [];
  let size = 0;
  for (const c of cards) {
    const next = o.rules && nextStep(c, o.rules, o.of ?? board);
    const l = `- #${c.id} [${c.state}${c.priority ? `, ${c.priority}` : ""}] ${c.who ? c.who.name : "nobody"}: ${c.title}${c.note && o.note ? ` (${cut(c.note.replace(/\s+/g, " "), o.note)})` : ""}${c.files?.length ? ` [files: ${c.files.map((f) => cut(f.name, 60)).join(", ")}]` : ""}${c.after?.length && next?.kind !== "wait" ? ` [after ${c.after.map((x) => "#" + x).join(", ")}]` : ""}${c.flow?.pr ? ` [pull request ${c.flow.pr.url}]` : ""}${next ? ` -> ${next.text}` : ""}`;
    if ((size += l.length + 1) > o.max) { lines.push(`- … and ${cards.length - lines.length} more`); break; }
    lines.push(l);
  }
  return lines.join("\n");
}
