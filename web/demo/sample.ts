import type { Block, ThreadPoll, ThreadSummary, Turn } from "../../shared/agentchat.ts";
import { boardView, type Card, type CardChange, CHANNEL_AGENT, CHANNEL_WS, changeBoard } from "../../shared/channel.ts";
import type { DeskView } from "../../shared/desk.ts";
import { reacted, YOU, type Emote, type Reaction } from "../../shared/follow.ts";
import { PERSONA_DEFAULTS, type Persona, type PersonaRef, type PersonaState } from "../../shared/persona.ts";
import type { AgentInfo } from "../chat/picker.tsx";
import type { Listed } from "../devicelist.ts";

/**
 * The devices, agents and chats of the sample on the first page, and what a device would answer about them. Everything on screen is the app's
 * own (web/chats.tsx and what it uses); only what is here is made up. The types are the app's too, so a change there shows up here.
 */
const START = Date.now(), MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOT_HERE = "This is a sample. Open Doroko to do that for real.";

const LAPTOP = "laptop", STATION = "workstation", HOME = "home-server";
/** `protocol`: newer than anything the app asks for, so that all of it is shown. */
const device = (id: string, name: string, os: string, arch: string): Listed => ({ id, name, favorite: id === LAPTOP, online: true, os, arch, version: "", protocol: 9999, last_seen: START, shared: true });
export const devices = [device(LAPTOP, "laptop", "darwin", "arm64"), device(STATION, "workstation", "linux", "x64"), device(HOME, "home server", "linux", "x64")];
const FOLDERS: Record<string, { id: string; name: string; path: string }[]> = {
  [LAPTOP]: [{ id: "shop", name: "shop-app", path: "~/code/shop-app" }, { id: "hello", name: "about-doroko", path: "~/about-doroko" }],
  [STATION]: [{ id: "api", name: "shop-api", path: "~/shop-api" }],
  [HOME]: [{ id: "infra", name: "infra", path: "/srv/infra" }],
};
const FILES: Record<string, string[]> = { shop: ["src/", "src/session.ts", "src/refresh.ts", "test/login.test.ts", "package.json"], api: ["src/server.ts", "src/orders.ts"], infra: ["compose.yml", "backup.sh"] };
const agent = (id: string, name: string): AgentInfo => ({ id, name, installed: true, sessions: true, images: true, enabled: true });
const CLAUDE = agent("claude-code", "Claude Code"), CODEX = agent("codex", "Codex"), OPENCODE = agent("opencode", "opencode"), ANTIGRAVITY = agent("antigravity", "Antigravity");
const INSTALLED: Record<string, AgentInfo[]> = { [LAPTOP]: [CLAUDE, CODEX, OPENCODE], [STATION]: [CODEX, CLAUDE, ANTIGRAVITY], [HOME]: [OPENCODE, CODEX] };
const nameOf = (id: string) => [CLAUDE, CODEX, OPENCODE, ANTIGRAVITY].find((a) => a.id === id)?.name ?? id;

// ---------------- the agents with a name ----------------
const persona = (id: string, name: string, emoji: string, hue: number, home: string, field: string, voice: string): Persona => ({
  id, name, emoji, hue, field, voice, from: "An invented colleague", kind: "character", work: [field], quirks: [], memories: [], strength: 2, home: { name: home }, level: 2, likes: 3, dislikes: 0, uses: 12, by: "you", createdAt: START - 40 * DAY, updatedAt: START - 2 * DAY, history: [],
});
const SHERLOCK = persona("sherlock", "Sherlock", "🔎", 210, "workstation", "debugging", "Precise. Trusts a test more than a feeling.");
const MOSS = persona("moss", "Moss", "🌿", 130, "home server", "looking after old code", "Calm and brief.");
const JUNIPER = persona("juniper", "Juniper", "🎨", 330, "laptop", "interface design", "Curious. Asks who it is for.");
const PEOPLE = [SHERLOCK, MOSS, JUNIPER];
const ref = (p: Persona): PersonaRef => ({ id: p.id, name: p.name, emoji: p.emoji, hue: p.hue, v: p.updatedAt });
const people: PersonaState = { settings: { ...PERSONA_DEFAULTS, enabled: true, grow: false, updatedAt: START - 30 * DAY }, personas: PEOPLE, runs: [], scout: true, rev: "sample" };

// ---------------- chats ----------------
type Chat = { dev: string; meta: ThreadSummary; turns: Turn[]; rev: number; /** What is still being written there. */ busy: Promise<void>; stop?: boolean; /** Of a channel, with the history of its cards. */ board?: Card[]; /** What happens there once somebody looks. */ next?: () => Promise<void> };
const chats = new Map<string, Chat>();
let ids = 0, told: (dev: string, ws: string) => void = () => {};
export const onNews = (f: typeof told) => { told = f; };
const newId = () => (++ids).toString(16).padStart(16, "0");

const text = (t: string): Block => ({ k: "text", text: t });
const step = (name: string, input: Record<string, unknown>, output = ""): Block => ({ k: "tool", id: newId(), name, input: JSON.stringify(input), status: "ok", output });
const turn = (at: number, more: Partial<Turn>, took = 0): Turn => ({ id: newId(), prompt: "", attachments: [], startedAt: at, endedAt: at + took, state: "done", blocks: [], rev: 1, ...more });
const said = (at: number, prompt: string, invited: string[] = [], reacts: Reaction[] = []) => turn(at, { prompt, message: { invited, host: true }, quiet: true, ...(reacts.length ? { reacts } : {}) });
const reply = (at: number, took: number, blocks: Block[], more: Partial<Turn> = {}) => turn(at, { via: "round", blocks, ...more }, took);
const by = (p: Persona): Partial<Turn> => ({ guest: true, persona: ref(p) });
const joined = (at: number, p: Persona, why: string) => turn(at, { presence: { joined: true, people: [ref(p)], why } });
const nod = (p: { id: string; name: string }, mark: Emote, at: number, on?: "ask"): Reaction => ({ id: p.id, name: p.name, mark, at, ...(on ? { on } : {}) });
const YOU_ARE = { id: YOU, name: "You" };

const lastText = (turns: Turn[]) => { const b = turns.findLast((t) => t.blocks.some((x) => x.k === "text"))?.blocks.findLast((x) => x.k === "text"); return b?.k === "text" ? b.text.replace(/[*`#]/g, "").slice(0, 160) : undefined; };
const present = (turns: Turn[]) => turns.flatMap((t) => (t.presence?.people ?? []).map((p) => ({ ...p, status: turns.some((x) => x.state === "running" && x.persona?.id === p.id) ? "working" as const : "reading" as const, why: t.presence!.why })));
function chat(dev: string, ws: string, agentId: string, title: string, turns: Turn[], more: Partial<ThreadSummary> = {}): Chat {
  const at = turns.at(-1)?.endedAt ?? Date.now(), id = newId();
  const c: Chat = { dev, turns, rev: 1, busy: Promise.resolve(), meta: { id, agent: agentId, ws, title, agents: true, createdAt: turns[0]?.startedAt ?? at, updatedAt: at, at, turns: turns.length, running: false, last: "done", preview: lastText(turns), participants: present(turns), ...more } };
  chats.set(id, c);
  return c;
}

const T = START - 24 * MIN;
const main = chat(LAPTOP, "shop", "claude-code", "Flaky login test", [
  said(T, "The login test fails about every third run. Can you find out why?"),
  reply(T + 4_000, 96_000, [
    step("Bash", { command: "bun test test/login.test.ts --rerun-each 12", description: "Run the login test twelve times" }, "8 pass\n4 fail"),
    step("Read", { file_path: "src/session.ts" }, "export async function renew(session: Session) { … }"),
    step("Edit", { file_path: "src/session.ts", old_string: "if (session.expired()) await renew(session);", new_string: "if (session.expired()) await (renewing ??= renew(session));" }),
    step("Bash", { command: "bun test test/login.test.ts --rerun-each 12", description: "Run it again" }, "12 pass\n0 fail"),
    text("Found it. Two requests could renew the same session at once, and the slower one signed you out again. The second now waits for the first.\n\nTwelve runs, no failures."),
  ], { reacts: [nod(YOU_ARE, "love", T + 3 * MIN)] }),
  said(T + 6 * MIN, "@Sherlock can you check that fix on the big machine?", ["sherlock"]),
  joined(T + 6 * MIN + 2_000, SHERLOCK, "you called it"),
  reply(T + 6 * MIN + 5_000, 184_000, [
    step("Bash", { command: "bun test test/login.test.ts --rerun-each 200", description: "Run the login test two hundred times" }, "200 pass\n0 fail"),
    step("Grep", { pattern: "renew\\(", path: "src" }, "src/session.ts:41\nsrc/refresh.ts:18"),
    text("It holds: 200 runs here, none failed.\n\n`src/refresh.ts` renews sessions the old way, though. The same thing can happen there."),
  ], { ...by(SHERLOCK), reacts: [nod({ id: "agent", name: "Claude Code" }, "agree", T + 10 * MIN)] }),
], { context: 41_000 });
const LAST = "Good catch. `src/refresh.ts` now waits as well, and I added a test for it.\n\nBoth pass. The change is ready for you to look at.";

// what somebody new wants to know, asked and answered in chats of their own
const ask = (question: string, short: string, p: Persona, answer: string, ago: number) =>
  chat(LAPTOP, "hello", "opencode", short, [said(START - ago, question), reply(START - ago + 3_000, 6_000, [text(answer)], by(p))]);
const NEW = [
  ask("Do I need to sign up for anything?", "Do I need an account?", MOSS, "No. There is no email and no password. Your browser makes a key, and that key is your account.\n\nIt also shows you a recovery code once. Keep that somewhere safe: nobody can reset it for you.", 3 * MIN),
  ask("Who can read what I write here?", "Who can read my chats?", SHERLOCK, "You, the agents you talk to, and the AI companies behind those agents.\n\nThe chats stay on your own computers. On the way to your browser they are end-to-end encrypted, so whatever sits in between cannot read them.", 5 * MIN),
  ask("Do I have to run a server for this?", "Do I need a server?", MOSS, "Only if you want one. Your browser and your computers talk to each other directly where they can.\n\nTo find each other they use public relays, or a server of your own. Neither can read your chats.", 8 * MIN),
  ask("How do I start?", "How do I start?", JUNIPER, "1. Choose **Open Doroko** at the top and create your account.\n2. Add a computer that has a coding agent on it: Claude Code, Codex, opencode or Antigravity.\n3. Choose a folder, and say what you need.\n\nThe agents use the sign-ins you already have.", 12 * MIN),
];
chat(STATION, "api", "codex", "Slow orders page", [
  said(START - 3 * HOUR, "The orders page takes four seconds. What is it doing?"),
  reply(START - 3 * HOUR + 5_000, 140_000, [step("Read", { file_path: "src/orders.ts" }, "…"), text("It asks the database once per order. One query for all of them brings it down to 180 ms. Want me to change it?")]),
  said(START - 2 * HOUR, "Yes please"),
  reply(START - 2 * HOUR + 4_000, 80_000, [step("Edit", { file_path: "src/orders.ts", old_string: "for (const o of orders) o.items = await itemsOf(o);", new_string: "const items = await itemsOfAll(orders);" }), text("Done: 180 ms with a thousand orders, and the tests pass.")], { reacts: [nod(YOU_ARE, "party", START - 2 * HOUR + 3 * MIN)] }),
]);
chat(HOME, "infra", "opencode", "Did the backup run?", [
  said(START - 9 * HOUR, "Did last night's backup run?"),
  reply(START - 9 * HOUR + 3_000, 21_000, [step("Bash", { command: "journalctl -u backup --since yesterday", description: "Read the backup log" }, "backup finished"), text("Yes, at 03:10. It took six minutes, and I restored one file from it to be sure.")]),
]);
chat(STATION, "api", "antigravity", "Name for the export button", [
  said(START - 26 * HOUR, "\"Export\", \"Download\" or \"Save as CSV\"?"),
  reply(START - 26 * HOUR + 3_000, 5_000, [text("**Save as CSV.** It says what you get.")]),
  joined(START - 26 * HOUR + MIN, JUNIPER, "it is about naming things"),
  reply(START - 26 * HOUR + MIN + 4_000, 6_000, [text("Agreed, and it is what people ask for in the feedback.")], by(JUNIPER)),
]);
const desks: Record<string, DeskView[]> = Object.fromEntries(devices.map((d) => [d.id, PEOPLE.filter((p) => p.home?.name === d.name).map((p): DeskView => ({
  id: p.id, thread: chat(d.id, "", "codex", p.name, [said(START - 30 * HOUR, "Good to have you here."), reply(START - 30 * HOUR + 3_000, 4_000, [text("Likewise. Tag me in any chat, on any of your computers.")], { persona: ref(p) })]).meta.id,
  agent: "codex", startedAt: START - 30 * DAY, updatedAt: START - 30 * HOUR, preview: "Likewise. Tag me in any chat, on any of your computers.", state: "idle", speak: 1, turns: 2, compactAt: 160_000, queue: [], workspaces: [], helpers: [], errands: [],
}))]));
const deskThreads = new Set(Object.values(desks).flat().map((d) => d.thread));

// ---------------- channels: agents that work side by side ----------------
/** A change on a channel's board, by one of them or by the visitor. */
function card(c: Chat, by: { id: string; name: string }, change: CardChange, at = Date.now()) {
  c.board = changeBoard(c.board ?? [], change, { id: by.id, name: by.name }, at, String(1 + Math.max(0, ...(c.board ?? []).map((x) => Number(x.id)))));
  c.meta.board = boardView(c.board); c.rev++;
}
const channel = (dev: string, name: string, topic: string, members: Persona[], at: number, turns: Turn[], more: Partial<ThreadSummary> = {}) =>
  chat(dev, CHANNEL_WS, CHANNEL_AGENT, name, [turn(at, { presence: { joined: true, people: members.map(ref), why: "you invited it" } }), ...turns], { topic, board: [], ...more });
const says = (p: Persona, at: number, words: string, more: Partial<Turn> = {}) => reply(at, 9_000, [text(words)], { ...by(p), ...more });

const R = START - 52 * MIN;
const covers = says(MOSS, R + 9 * MIN, "It does: on small phones the menu covers **Pay**. I take that one first, then the way is free for you.", { reacts: [nod(SHERLOCK, "agree", R + 10 * MIN)] });
const fixing = turn(START - 40_000, { via: "round", state: "running", ...by(MOSS), blocks: [step("Read", { file_path: "src/menu.css" }, ".menu { position: fixed; bottom: 0; … }")] });
fixing.endedAt = 0;
const release = channel(LAPTOP, "shop-release", "Version 2.4 goes out on Friday", PEOPLE, R - MIN, [
  said(R, "We release 2.4 on Friday. Take what you can from the board, and tell each other when something is in the way."),
  says(SHERLOCK, R + 4 * MIN, "I try the update on a copy of the shop. Moss, does the old phone layout still get in the way of paying? Then I wait for you."),
  covers,
  says(JUNIPER, R + 21 * MIN, "The home page is lighter: its pictures went from 1.9 MB to 340 KB. I write what's new as soon as I know what is in.", { reacts: [nod(YOU_ARE, "love", R + 24 * MIN)] }),
  fixing,
], { running: true, last: "running" });
card(release, SHERLOCK, { title: "Check the login fix on the big machine", state: "done", who: SHERLOCK, note: "200 runs, none failed." }, R + 2 * MIN);
card(release, YOU_ARE, { title: "The menu covers Pay on small phones", priority: "urgent" }, R + 3 * MIN);
card(release, MOSS, { id: "2", state: "doing", who: MOSS }, R + 9 * MIN);
card(release, YOU_ARE, { title: "Try the update on a copy of the shop", priority: "high", who: SHERLOCK, note: "With real numbers: 40,000 orders." }, R + 3 * MIN);
card(release, YOU_ARE, { title: "Write what's new for customers", priority: "medium", who: JUNIPER }, R + 3 * MIN);
card(release, YOU_ARE, { title: "Choose the hour", who: YOU_ARE, note: "Friday morning, or after lunch?" }, R + 5 * MIN);
card(release, JUNIPER, { title: "Smaller pictures on the home page", state: "done", who: JUNIPER, note: "1.9 MB before, 340 KB now." }, R + 21 * MIN);
{ // two of them settle something in a thread, out of everybody's way
  const side = branch(release, covers.id), t = R + 11 * MIN;
  side.turns.push(says(JUNIPER, t, "Can the button stay where it is? People look for it there."), says(MOSS, t + 2 * MIN, "Yes. I move the menu up instead."), says(JUNIPER, t + 3 * MIN, "Perfect, thank you."));
  touch(side); side.meta.at = side.meta.updatedAt = side.turns.at(-1)!.endedAt;
  Object.assign(release.meta.threads![0]!, { at: side.meta.at, updatedAt: side.meta.at });
}
release.next = async () => {
  await write(release, "The menu no longer covers **Pay**, on the smallest phone too, and the button stayed where it was. Sherlock, the way is free.", {}, [
    step("Edit", { file_path: "src/menu.css", old_string: "bottom: 0;", new_string: "bottom: var(--pay-height);" }), step("Bash", { command: "bun test test/phone.test.ts", description: "Try it on six phone sizes" }, "6 pass\n0 fail"),
  ], fixing);
  card(release, MOSS, { id: "2", state: "done", note: "Tried on six phone sizes." }); card(release, SHERLOCK, { id: "3", state: "doing" }); touch(release); await wait(1200);
  await write(release, "Then I go on. The update ran on the copy: 40,000 orders in 90 seconds, and every one is still there.", by(SHERLOCK), [step("Bash", { command: "bun run update --on copy", description: "Update the copy of the shop" }, "40000 of 40000 orders")]);
  card(release, SHERLOCK, { id: "3", state: "done" }); card(release, JUNIPER, { id: "4", state: "doing" }); touch(release); await wait(1200);
  await write(release, "So everything is in. What's new, in short:\n\n- Paying works on every phone\n- The home page opens much faster\n- You stay signed in\n\nOnly the hour is left, and that card is yours.", by(JUNIPER));
  card(release, JUNIPER, { id: "4", state: "done" }); touch(release);
};
const S = START - 7 * HOUR;
const closet = channel(HOME, "server-closet", "What runs at home, and what needs care", [MOSS, SHERLOCK], S - DAY, [
  says(MOSS, S, "The disk is 91% full. Most of it is old logs. May I delete those from before June?"),
  said(S + 12 * MIN, "Yes, but keep the ones of the shop."),
  reply(S + 13 * MIN, 48_000, [step("Bash", { command: "journalctl --vacuum-time=180d", description: "Delete old logs" }, "freed 212 GB"), text("Done: 54% now, and the shop's logs are all there. I look again every Monday.")], { ...by(MOSS), reacts: [nod(YOU_ARE, "love", S + 20 * MIN), nod(SHERLOCK, "agree", S + 16 * MIN)] }),
]);
card(closet, MOSS, { title: "Make room on the disk", state: "done", who: MOSS, note: "91% before, 54% now." }, S + 14 * MIN);
card(closet, SHERLOCK, { title: "Find out why the fan is loud at night", priority: "low", who: SHERLOCK }, S + 30 * MIN);

/** The chat that is open first, and those that count as read before. */
export const FIRST = ["c", main.dev, main.meta.ws, main.meta.id];
export const READ = [...chats.values()].filter((c) => c !== main && c !== release && !NEW.includes(c)).map((c) => c.meta.id);

// ---------------- writing in them ----------------
function touch(c: Chat, ...changed: Turn[]) {
  c.rev++;
  for (const t of changed) t.rev = c.rev;
  const run = c.turns.some((t) => t.state === "running"), last = c.turns.at(-1);
  Object.assign(c.meta, { running: run, turns: c.turns.length, updatedAt: Date.now(), at: last?.endedAt || last?.startedAt || Date.now(), last: run ? "running" : "done", preview: lastText(c.turns), participants: present(c.turns) });
  const up = c.meta.branch && chats.get(c.meta.branch.parent), view = up && up.meta.threads?.find((k) => k.id === c.meta.id);
  if (up && view) { Object.assign(view, { turns: c.turns.length, running: run, updatedAt: c.meta.updatedAt, at: c.meta.at, preview: c.meta.preview }); up.rev++; }
  told(c.dev, c.meta.ws);
}
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** A reply, written word by word as an agent's is. */
async function write(c: Chat, words: string, more: Partial<Turn> = {}, steps: Block[] = [], begun?: Turn) {
  const t = begun ?? turn(Date.now(), { via: "round", state: "running", ...more });
  t.endedAt = 0; c.stop = false;
  if (!begun) c.turns.push(t);
  touch(c, t);
  for (const s of steps) {
    if (s.k !== "tool" || c.stop) continue;
    const now: Block = { ...s, status: "running", output: "" };
    t.blocks = [...t.blocks, now]; touch(c, t); await wait(1300);
    t.blocks = [...t.blocks.slice(0, -1), s]; touch(c, t);
  }
  await wait(600);
  const parts = words.match(/\S+\s*/g) ?? [], before = t.blocks;
  for (let n = 4; !c.stop; n += 4) {
    t.blocks = [...before, text(parts.slice(0, n).join(""))]; touch(c, t);
    if (n >= parts.length) break;
    await wait(110);
  }
  t.state = c.stop ? "stopped" : "done"; t.endedAt = Date.now(); touch(c, t);
}
/** The first chat's last reply is written while the visitor looks on. */
export const begin = () => { main.busy = main.busy.then(() => write(main, LAST, {}, [
  step("Edit", { file_path: "src/refresh.ts", old_string: "await renew(session);", new_string: "await (renewing ??= renew(session));" }),
  step("Bash", { command: "bun test", description: "Run all tests" }, "31 pass\n0 fail"),
])); return main.busy; };

const ANSWERS: [RegExp, Chat][] = [[/sign ?up|account|e-?mail|password|log ?in/i, NEW[0]!], [/\bread\b|private|privacy|secur|encrypt|\bsafe/i, NEW[1]!], [/server|relay|cloud|host/i, NEW[2]!], [/start|install|set ?up|begin/i, NEW[3]!]];
function scripted(c: Chat, words: string, who?: Persona): string {
  const known = ANSWERS.find(([r]) => r.test(words))?.[1], where = devices.find((d) => d.id === c.dev)!.name;
  if (known) return answerIn(known);
  const on = who?.home?.name ?? where, folder = FOLDERS[c.dev]!.find((w) => w.id === c.meta.ws)?.name;
  return `This is a sample, so nothing was sent and no agent ran.\n\nIn your own Doroko, that message would go encrypted to ${who ? `me on your ${on}` : `${nameOf(c.meta.agent)} on your ${on}`}${folder && !who ? `, in \`${folder}\`` : ""}, and you would watch the work here.`;
}
const answerIn = (c: Chat) => { const b = c.turns.at(-1)!.blocks[0]!; return b.k === "text" ? b.text : ""; };

function send(dev: string, p: Record<string, any>): ThreadSummary {
  const prompt = String(p.prompt ?? "");
  const c = p.thread ? need(p.thread) : chat(dev, p.ws, p.agent, prompt.slice(0, 60) || "New chat", []);
  const tagged: Persona[] = PEOPLE.filter((x) => p.tag?.includes(x.id));
  const message = said(Date.now(), prompt, tagged.map((x) => x.id));
  c.turns.push(message); touch(c, message);
  const desk = Object.values(desks).flat().find((d) => d.thread === c.meta.id), self = desk && PEOPLE.find((x) => x.id === desk.id);
  if (c.meta.ws === CHANNEL_WS && !tagged.length) tagged.push(PEOPLE.find((x) => c.meta.participants?.some((m) => m.id === x.id)) ?? JUNIPER); // one of its members answers
  c.busy = c.busy.then(async () => {
    await wait(500);
    if (self) return write(c, scripted(c, prompt, self), { persona: ref(self) });
    for (const x of tagged) {
      if (!c.turns.some((t) => t.persona?.id === x.id || t.presence?.people.some((m) => m.id === x.id))) { const t = joined(Date.now(), x, "you called it"); c.turns.push(t); touch(c, t); await wait(500); }
      await write(c, scripted(c, prompt, x), by(x));
    }
    if (!tagged.length) await write(c, scripted(c, prompt));
  });
  return c.meta;
}
function branch(c: Chat, turnId: string, on?: "ask"): Chat {
  const n = c.turns.findIndex((t) => t.id === turnId) + 1, from = c.turns[n - 1];
  if (!from) throw new Error("unknown reply");
  const title = `↳ ${c.meta.title}`, now = Date.now(), b = from.blocks.findLast((x) => x.k === "text");
  const side = chat(c.dev, c.meta.ws, c.meta.agent, title, [], {
    branch: { parent: c.meta.id, turn: turnId, n, title: c.meta.title, at: now, ...(on ? { on } : {}) },
    branchOrigin: { name: on ? "You" : from.persona?.name ?? nameOf(c.meta.agent), at: from.startedAt, text: on ? from.prompt : b?.k === "text" ? b.text : "" },
  });
  c.meta.threads = [...c.meta.threads ?? [], { id: side.meta.id, turn: turnId, ...(on ? { on } : {}), title, turns: 0, running: false, updatedAt: now }];
  touch(c);
  return side;
}
const need = (id: string) => { const c = chats.get(id); if (!c) throw new Error("unknown thread"); return c; };

/** What a device answers. Whatever is missing here says that this is a sample, as it would only do something on a real device. */
export function answer(dev: string, method: string, p: Record<string, any>): unknown {
  switch (method) {
    case "ws.list": return FOLDERS[dev] ?? [];
    case "agents.detect": return INSTALLED[dev] ?? [];
    case "agent.models": return { agent: p.agent, checkedAt: START, models: [], effortLabel: "Effort", note: "Your own Doroko lists the models each agent offers." };
    case "persona.list": return people;
    case "desk.list": return desks[dev] ?? [];
    case "chat.threads": return [...chats.values()].filter((c) => c.dev === dev && !deskThreads.has(c.meta.id)).map((c) => c.meta);
    case "chat.thread": {
      const c = need(p.thread), from = Number(p.rev) || 0;
      if (c.next && location.hash.includes(c.meta.id)) { const go = c.next; delete c.next; c.busy = c.busy.then(() => wait(1500)).then(go); }
      return { thread: c.meta, rev: c.rev, turns: c.turns.filter((t) => t.rev > from || !from), total: c.turns.length, boot: "sample" } satisfies ThreadPoll; }
    case "channel.card": {
      const c = need(p.thread), { thread: _, who, ...change } = p;
      if (p.add?.length) throw new Error(NOT_HERE);
      card(c, YOU_ARE, { ...change, ...(who !== undefined ? { who: who === YOU ? YOU_ARE : PEOPLE.find((x) => x.id === who) ?? null } : {}) } as CardChange); touch(c);
      return { board: c.meta.board };
    }
    case "channel.history": return { log: need(p.thread).board?.find((x) => x.id === p.id)?.log ?? [] };
    case "chat.send": dispatchEvent(new Event("doroko:tried")); return send(dev, p);
    case "chat.stop": case "chat.stopTurn": need(p.thread).stop = true; return true;
    case "chat.branch": return branch(need(p.thread), p.turn, p.on).meta;
    case "chat.react": { const c = need(p.thread), t = c.turns.find((x) => x.id === p.turn); if (t) { t.reacts = reacted(t.reacts, nod(YOU_ARE, p.mark, Date.now(), p.on), p.set); touch(c, t); } return true; }
    case "chat.resolve": { const c = need(p.thread); if (p.resolved) c.meta.resolved = { at: Date.now() }; else delete c.meta.resolved; touch(c); return true; }
    case "fs.tree": return { entries: (FILES[p.ws] ?? []).filter((f) => !f.slice(0, -1).includes("/")).map((f) => f.endsWith("/") ? { name: f.slice(0, -1), type: "dir" } : { name: f, type: "file" }) };
    case "fs.find": return { results: (FILES[p.ws] ?? []).filter((f) => f.toLowerCase().includes(String(p.q).toLowerCase())) };
    case "git.status": return { branch: "main", ahead: 0, behind: 0, upstream: "origin/main", entries: p.ws === "shop" ? [{ path: "src/session.ts" }, { path: "src/refresh.ts" }] : [] };
    case "inbox.list": case "chat.lists": case "mesh.list": return [];
    case "chat.seen": return { at: {} };
    default: throw new Error(NOT_HERE);
  }
}
