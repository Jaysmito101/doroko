import { readFileSync } from "node:fs";
import { join } from "node:path";
import { plainWords, threadOf } from "../shared/alerts.ts";
import { BRIDGE_LIMITS, type DeviceNotice } from "../shared/bridge.ts";
import type { Block, Thread, Turn } from "../shared/agentchat.ts";
import { DESK_WS } from "../shared/desk.ts";
import { isChannel } from "../shared/channel.ts";
import { HOST, type PersonaRef } from "../shared/persona.ts";
import { CONNECTORS } from "./agents.ts";
import { writeAtomic } from "./atomicfile.ts";
import { threads } from "./chatstate.ts";
import { configDir } from "./paths.ts";
import { browserHere } from "./presence.ts";

/**
 * What a notification is about: which conversation (and side thread), which message, who, and what was said. Whoever sends one
 * (daemon/uplink.ts sendNotice) only names the conversation. Also remembers which open question each one announced, so that it leaves
 * "Needs you" on every device once the question is settled, wherever that happened.
 */
export type Notice = Omit<DeviceNotice, "t">;
type Ask = Extract<Block, { k: "ask" }>;

const nameOf = (agent: string) => CONNECTORS.find((c) => c.id === agent)?.name ?? agent;
const open = (b: Ask) => b.state === "waiting" || b.state === "open";
/** The question in a conversation, and the message it is in (newest first). */
function findAsk(t: Thread, ask: string): { turn: Turn; b: Ask } | undefined {
  for (let i = t.turnList.length - 1; i >= 0; i--) { const turn = t.turnList[i]!, b = turn.blocks.find((x): x is Ask => x.k === "ask" && x.id === ask); if (b) return { turn, b }; }
}

/** Everything the notification can say about where it comes from. */
export function describe(n: Notice): Notice {
  const t = n.thread ? threads.get(n.thread) : undefined;
  if (!t) return n;
  const path = [t.id];
  let root = t;
  for (let p = threads.get(t.branch?.parent ?? ""); p && !path.includes(p.id); p = threads.get(p.branch?.parent ?? "")) { path.unshift(p.id); root = p; }
  const turn = (n.turn ? t.turnList.find((x) => x.id === n.turn) : undefined) ?? (n.ask ? findAsk(t, n.ask)?.turn : undefined) ?? t.turnList.findLast((x) => x.state === "running" && !x.held) ?? t.turnList.at(-1);
  const p = turn?.guest || t.desk ? turn?.persona : undefined;
  const who: PersonaRef = p ? { id: p.id, name: p.name, emoji: p.emoji, hue: p.hue, v: p.v } : { id: HOST, name: nameOf(t.agent), emoji: "", hue: 0, v: 0, agent: t.agent };
  return {
    ...n, ws: t.desk ? DESK_WS : root.ws, thread: root.id, ...(path.length > 1 ? { side: path.slice(1).join(".").slice(-(17 * 8 - 1)) } : {}),
    ...(turn ? { turn: turn.id } : {}), ...(t.desk ? { desk: t.desk.persona } : {}), chat: t.desk ? t.title : isChannel(root) ? `#${root.title}` : root.title, who: t.desk && !p ? { ...who, id: t.desk.persona, name: t.title } : who,
  };
}

/** A question for the person, with its own words. `guarded`: it holds something (a command, a message) that stays off lock screens. */
export function askNotice(ws: string, thread: string | undefined, b: { id: string; question: string; options: string[]; allowText: boolean; kind?: string; title?: string }, guarded = false): Notice {
  const what = b.kind === "form" ? `Fill in: ${b.title}` : b.kind === "plan" ? `Sign off the plan: ${b.title}` : b.kind === "review" ? `Review the changes: ${b.title}` : b.kind === "secret" ? `Enter a secret: ${b.title}` : b.question;
  const whole = !b.kind && what.length <= BRIDGE_LIMITS.noticeBody;
  const n = describe({ ws, ...(thread ? { thread } : {}), kind: "ask", level: "warn", title: "", body: what, ask: b.id, ...(guarded ? { private: true } : {}),
    // answered right in the list only when all of it can be read there
    ...(whole && b.options.length ? { options: b.options } : {}), ...(whole && b.allowText ? { allowText: true } : {}) });
  const name = n.who?.name ?? "An agent";
  return { ...n, title: b.options.join() === "Allow,Deny" ? `${name} asks for permission` : `${name} asks you` };
}

const LONG_MS = 30_000;
/** A reply the person asked for is over: worth a notification when it took a while, or they left. What the reply already told them is not said twice. */
export function replyNotice(t: Thread, turn: Turn, here = browserHere()): Notice | null {
  if (t.helper || turn.quiet || turn.read || turn.imported || (turn.state !== "done" && turn.state !== "error")) return null;
  if (turn.via && ["compact", "persona", "round", "call"].includes(turn.via) && !turn.guest) return null;
  if (turn.via === "compact" || turn.by || t.limitWait || turn.state === "done" && t.queue?.length) return null;
  if (turn.blocks.some((b) => b.k === "notice" || b.k === "ask" && open(b))) return null;
  if (here && turn.endedAt - turn.startedAt < LONG_MS) return null;
  const failed = turn.state === "error";
  const said = failed ? turn.blocks.findLast((b) => b.k === "error")?.text ?? "" : turn.blocks.findLast((b): b is Extract<Block, { k: "text" }> => b.k === "text" && !!b.text.trim())?.text ?? "";
  if (!said.trim()) return null;
  const n = describe({ ws: t.ws, thread: t.id, turn: turn.id, kind: "reply", level: failed ? "error" : "success", title: "", body: plainWords(said, 400) });
  return { ...n, title: `${n.who?.name ?? "The agent"} ${failed ? "could not finish" : "replied"}` };
}

// ---------------- questions that were announced ----------------
type Kept = Record<string, { id: number; thread: string }>;
let kept: Kept | undefined;
const file = () => join(configDir(), "asked.json");
function load(): Kept {
  if (kept) return kept;
  try { const j = JSON.parse(readFileSync(file(), "utf8")); kept = j && typeof j === "object" && !Array.isArray(j) ? j as Kept : {}; } catch { kept = {}; }
  return kept;
}
const save = () => { try { writeAtomic(file(), JSON.stringify(kept)); } catch { /* it is looked at again */ } };

/** The notification of this question is in the list now. */
export function announced(n: Notice, id: number) {
  if (!n.ask) return;
  load()[n.ask] = { id, thread: threadOf(n) };
  save(); settled();
}
/** The notifications whose question was answered, closed or deleted with its chat. */
export function over(): number[] {
  const all = load(), done: number[] = [];
  for (const [ask, { id, thread }] of Object.entries(all)) {
    const t = threads.get(thread), hit = t && findAsk(t, ask);
    if (hit && open(hit.b)) continue;
    done.push(id); delete all[ask];
  }
  if (done.length) save();
  return done;
}
let timer: ReturnType<typeof setTimeout> | undefined, look: ReturnType<typeof setInterval> | undefined;
async function tidy() {
  if (!Object.keys(load()).length) return;
  const done = over();
  if (!done.length) return;
  const { replica } = await import("./peerruntime.ts");
  replica().inbox(done);
  (await import("./rtcrpc.ts")).inboxChanged();
}
/** A question may have been settled: look soon, on every way there is to settle one. */
export function settled() { clearTimeout(timer); timer = setTimeout(() => void tidy().catch(() => {}), 250); timer.unref?.(); }
/** Once the conversations are loaded: what was settled while Doroko was off, then now and then for whatever nobody told us about. */
export function start() { settled(); look ??= setInterval(settled, 30_000); look.unref?.(); }
export const _reset = () => { kept = undefined; };
