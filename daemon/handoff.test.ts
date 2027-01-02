import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validPeerOp } from "../shared/peerops.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-handoff-")), was = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
process.env.XDG_CONFIG_HOME = tmp; process.env.LOCALAPPDATA = tmp;
const chat = await import("./agentchat.ts"), desks = await import("./desks.ts"), P = await import("./persona.ts"), { hooks } = await import("./chatstate.ts"), { configDir } = await import("./paths.ts"), peers = await import("./peerruntime.ts"), H = await import("./handoff.ts"), { channelFlow } = await import("./channelflow.ts"), { saveConfig } = await import("./config.ts"), pause = await import("./pause.ts"), places = await import("./places.ts");
mkdirSync(join(configDir(), "channel-work"), { recursive: true }); writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ agents: { enabled: true, remoteMessages: true } }));
const log = { info() {}, warn() {}, error() {} } as any, DEV = "abcdefgh12345678", YOU = { id: "you", name: "You" };
let ann: any, ben: any, carla: any, link: any, n = 0, reply: (op: any) => string = () => "(no reply)";
const asked: { to: string; prompt: string; thread: string }[] = [];
beforeAll(() => {
  hooks.desks = desks as any; saveConfig({ deviceId: DEV }); P.setSettings({ enabled: true, updatedAt: Date.now() });
  [ann, ben, carla] = ["Annika", "Benno", "Carla"].map((name) => { const p = P.create({ name, voice: "calm", work: ["maps"], field: "maps" }, "you"); P.setHome(p.id, "elsewhere"); return P.get(p.id)!; });
  const jobs = new Map<string, any>();
  link = spyOn(peers, "node").mockReturnValue({ connect: async () => ({ call: async (raw: unknown) => {
    const op = validPeerOp(JSON.parse(JSON.stringify(raw))) as any; if (!op) throw new Error("invalid request");
    if (op.q === "call") { const job = (++n).toString(16).padStart(16, "0"); jobs.set(job, op); if (!op.participation) asked.push({ to: op.persona, prompt: op.prompt, thread: op.thread }); return { job }; }
    return { state: op.q === "stop" ? "stopped" : "done", blocks: [{ k: "text", text: jobs.get(op.job).participation ? "(no reply)" : reply(jobs.get(op.job)) }] };
  } }) } as any);
});
afterAll(async () => { await Bun.sleep(900); link.mockRestore(); for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

const until = async (f: () => unknown) => { for (let i = 0; i < 300 && !f(); i++) await Bun.sleep(20); expect(f()).toBeTruthy(); };
const ran = (run: string, r: object) => writeFileSync(join(configDir(), "channel-work", run + ".json"), JSON.stringify(r)), SAVED = { base: "a".repeat(40), head: "b".repeat(40), bytes: 10, files: ["map.ts"] };
const make = (name: string, rules?: any) => { asked.length = 0; reply = () => "(no reply)"; const t = chat.kit.threads.get(chat.createChannel(log, { name, agents: [ann.id, ben.id, carla.id], workspaces: [{ name: "app", device: "Desk", dev: DEV, ws: "app" }], ...(rules ? { rules } : {}) }).id)! as any; chat.setCard(t, { title: "Page the board", who: { id: ann.id, name: ann.name }, state: "doing" }, { id: ann.id, name: ann.name }); return t; };
/** A worker of Annika's on the card ended like this. */
const ends = async (t: any, r: object, more = {}) => { const run = (0xf00 + ++n).toString(16).padStart(16, "0"), c = t.board[0]; (c.flow ??= {}).active = { run, name: "app", device: "Desk", dev: DEV, ws: "app", by: { id: ann.id, name: ann.name }, ...more }; ran(run, r); H.lookAtWork(log); await until(() => !c.flow.active); return c; };

test("a card goes from worker to reviewer, back and to Done, each time calling only who is next", async () => {
  const t = make("relay", { reviews: 1, owner: false, reviewers: [] });
  let c = await ends(t, { state: "done", note: "Cursor paging is in.", ...SAVED }); expect(c).toMatchObject({ state: "review", flow: { revisions: [{ no: 1, summary: "Cursor paging is in." }] } });
  await until(() => asked.length === 1); const who = [ben, carla].find((p) => p.id === asked[0]!.to)!; expect(asked[0]!.prompt).toContain("Revision 1 of #1"); expect(asked[0]!.prompt).toContain("Cursor paging is in.");
  const th = chat.kit.threads.get(c.flow.thread)! as any; expect(asked[0]!.thread).toBe(th.id); expect(th.title).toBe("↳ #1: Page the board"); expect(t.turnList.filter(desks.exchangeMessage)).toHaveLength(0); // the channel is not woken
  const back = await channelFlow(log, t, { action: "review", card: "1", pass: false, text: "It skips moved cards" }, { id: who.id, name: who.name }) as any; expect(back.next).toContain("Annika has been called"); expect(c.state).toBe("doing");
  await until(() => asked.length === 2); expect(asked[1]).toMatchObject({ to: ann.id, thread: th.id }); expect(asked[1]!.prompt).toContain("It skips moved cards");
  c = await ends(t, { state: "done", note: "Fixed.", ...SAVED }); await until(() => asked.length === 3); expect(asked[2]!.to).toBe(who.id); // the same one looks again
  expect(asked[2]!.prompt).toContain("What had to change since the last one"); expect(asked[2]!.prompt).toContain("It skips moved cards");
  const end = await channelFlow(log, t, { action: "review", card: "1", pass: true, text: "Good" }, { id: who.id, name: who.name }) as any; expect(end.next).toContain("the card is done"); expect(t.board[0].state).toBe("done"); await Bun.sleep(200); expect(asked).toHaveLength(3); chat.del(log, t.id);
}, 20_000);

test("what needs the person goes to them, once, and their word counts", async () => {
  const t = make("owner", { reviews: 1, owner: true, reviewers: [ben.id] }), c = await ends(t, { state: "done", note: "Done.", ...SAVED }), me = { id: ben.id, name: ben.name }; await until(() => asked.length === 1); expect(asked[0]!.to).toBe(ben.id);
  await channelFlow(log, t, { action: "review", card: "1", revision: 1, pass: true, text: "Fine by me" }, YOU); await Bun.sleep(200); expect(asked).toHaveLength(1); expect(c.state).toBe("review"); // Benno has been asked already
  expect((await channelFlow(log, t, { action: "review", card: "1", pass: true, text: "Good" }, me) as any).next).toContain("done"); expect(c.state).toBe("done");
  chat.setCard(t, { id: "1", state: "review" }, YOU); pause.pause(log, t, "stop"); const again = t.board[0]; await channelFlow(log, t, { action: "review", card: "1", revision: 1, pass: false, text: "Wrong colour" }, YOU); expect(pause.isPaused(t)).toBe(false); await until(() => asked.length === 2); expect(asked[1]).toMatchObject({ to: ann.id }); expect(asked[1]!.prompt).toContain("the person wants changes"); expect(again.state).toBe("doing");
  again.flow.active = { run: "ab".repeat(8), name: "app", device: "Desk", dev: DEV, ws: "app", by: { id: ann.id, name: ann.name } }; await channelFlow(log, t, { action: "review", card: "1", pass: true, text: "Good" }, me); expect(again.state).not.toBe("done"); delete again.flow.active; // still being worked on
  again.flow.revisions = [1, 2, 3, 4].map((no) => ({ ...again.flow.revisions[0], no })); expect((await channelFlow(log, t, { action: "review", card: "1", pass: false, text: "Still wrong" }, me) as any).next).toContain("Nobody was called"); await Bun.sleep(200); expect(asked).toHaveLength(2); chat.del(log, t.id);
}, 20_000);

test("a run that fails, is stopped or changes nothing frees its workspace; a paused channel waits", async () => {
  const t = make("ends"); await ends(t, { state: "error", note: "No tokens" }); await until(() => asked.length === 1); expect(asked[0]!.prompt).toContain("No tokens"); expect(asked[0]!.prompt).toContain("start it again");
  await ends(t, { state: "error", note: "No tokens" }); await until(() => asked.length === 2); expect(asked[1]!.prompt).toContain("do not start it once more"); await ends(t, { state: "stopped" }); await Bun.sleep(200); expect(asked).toHaveLength(2);
  reply = () => "CHANNEL: The board has 100 cards at most."; await ends(t, { state: "done", note: "Only looked.", ...SAVED, bytes: 0 }); await until(() => t.turnList.some((x: any) => x.blocks[0]?.text === "The board has 100 cards at most.")); expect(asked[2]!.prompt).toContain("changed no files");
  const run = "ee".repeat(8), c = t.board[0]; pause.pause(log, t, "wait"); c.flow.active = { run, name: "app", device: "Desk", dev: DEV, ws: "app", by: { id: ann.id, name: ann.name } }; ran(run, { state: "done", note: "x", ...SAVED }); H.lookAtWork(log); await Bun.sleep(200); expect(c.flow.active).toBeDefined();
  pause.resume(log, t); H.lookAtWork(log); await until(() => !c.flow.active); await until(() => asked.length === 4); expect(asked[3]!.prompt).toContain("No review is asked for"); chat.del(log, t.id);
}, 20_000);

const rested = (t: any) => chat.kit.familyThreads(t).every((x: any) => x.turnList.every((y: any) => y.state !== "running"));
test("a card that stands still comes back to its owner, then the coordinator, then rests as stuck", async () => {
  const F = await import("./followup.ts"), { boardView } = await import("../shared/channel.ts"), MIN = 60_000, t = make("still"), c = t.board[0]; let now = Date.now();
  // time passes for the board and its thread alike
  const later = (ms: number) => { now += ms; F.followUp(log, now); }, idle = async (k: number) => { await until(() => asked.length === k && rested(t)); };
  chat.setChannel(log, { thread: t.id, agents: [], lead: carla.id }); expect(desks.readingNote(t, carla, [])).toContain("You coordinate this channel"); expect(desks.readingNote(t, ann, [])).toContain("Carla coordinates this channel");
  await ends(t, { state: "done", note: "Read it all, a plan is below.", ...SAVED, bytes: 0 }); await idle(1); expect(t.board[0].flow.report).toMatchObject({ state: "done", text: "Read it all, a plan is below." });
  later(5 * MIN); await Bun.sleep(150); expect(asked).toHaveLength(1);
  later(6 * MIN); await idle(2); expect(asked[1]!.to).toBe(ann.id); expect(asked[1]!.prompt).toContain("Read it all, a plan is below.");
  later(5 * MIN); await Bun.sleep(150); expect(asked).toHaveLength(2);
  later(15 * MIN); await idle(3); expect(asked[2]!.to).toBe(carla.id); expect(asked[2]!.prompt).toContain("@name Annika"); expect(boardView(t.board)[0]!.next!.stuck).toBeUndefined();
  later(31 * MIN); await idle(4); expect(asked[3]!.prompt).toContain("CHANNEL:"); expect(boardView(t.board)[0]!.next!.stuck).toBe(true);
  later(600 * MIN); await Bun.sleep(150); expect(asked).toHaveLength(4); // it rests
  await channelFlow(log, t, { action: "nudge", card: c.id }, YOU); await idle(5); expect(asked[4]).toMatchObject({ to: ann.id }); expect(boardView(t.board)[0]!.next!.stuck).toBeUndefined();
  pause.pause(log, t, "wait"); later(60 * MIN); await Bun.sleep(150); expect(asked).toHaveLength(5); chat.del(log, t.id);
}, 20_000);

test("whoever is at work, here or in another channel, is not reminded of other cards, and nobody else is asked about them", async () => {
  const F = await import("./followup.ts"), MIN = 60_000, t = make("busy"), A = { id: ann.id, name: ann.name }, other = make("elsewhere"); chat.setChannel(log, { thread: t.id, agents: [], lead: carla.id });
  other.board[0].flow = { active: { run: "ab".repeat(8), name: "app", device: "Desk", dev: DEV, ws: "app", by: A } }; const now = Date.now();
  for (const m of [12, 40, 90]) { F.followUp(log, now + m * MIN); await Bun.sleep(60); } expect(asked).toHaveLength(0);
  delete other.board[0].flow.active; chat.del(log, other.id); F.followUp(log, now + 92 * MIN); await Bun.sleep(100); expect(asked).toHaveLength(0); // it has just ended
  F.followUp(log, now + 94 * MIN); await until(() => asked.length === 1); expect(asked[0]!.to).toBe(ann.id); expect(asked[0]!.prompt).toContain('#1 "Page the board" stands still'); chat.del(log, t.id);
}, 20_000);

test("a worker that ran out of usage keeps its card, which says when it goes on; for a long time without usage the coordinator is asked", async () => {
  const F = await import("./followup.ts"), { nextStep } = await import("../shared/channelflow.ts"), MIN = 60_000, t = make("spent"), c = t.board[0], run = "ce".repeat(8), back = Date.now() + 90 * MIN; chat.setChannel(log, { thread: t.id, agents: [], lead: carla.id });
  c.flow = { active: { run, name: "app", device: "Desk", dev: DEV, ws: "app", by: { id: ann.id, name: ann.name } } }; const work = c.flow.active;
  await H.finished(log, t, c, work, { state: "waiting", until: back }); await H.finished(log, t, c, work, { state: "waiting", until: back }); expect(nextStep(c, t.channelRules)!.text).toStartWith("Out of usage: Annika's worker goes on at "); expect(c.log.filter((x: any) => /ran out of usage/.test(x.what))).toHaveLength(1);
  await H.finished(log, t, c, work, { state: "running" }); expect(nextStep(c, t.channelRules)!.text).toBe("Annika's worker is on it"); expect(asked).toHaveLength(0); delete c.flow;
  const out = spyOn(desks, "outUntil").mockImplementation((id) => id === ann.id ? Date.now() + 120 * MIN : 0);
  try {
    F.followUp(log, Date.now() + 15 * MIN); await Bun.sleep(80); expect(asked).toHaveLength(0); // back soon
    out.mockImplementation((id) => id === ann.id ? Date.now() + 3 * 24 * 60 * MIN : 0); F.followUp(log, Date.now() + 20 * MIN); await until(() => asked.length === 1); expect(asked[0]!.to).toBe(carla.id); expect(asked[0]!.prompt).toContain("Out of usage: Annika until ");
  } finally { out.mockRestore(); } chat.del(log, t.id);
}, 20_000);

test("what a restart or a stop swallowed is called again; changes asked for stay visible wherever the card is put", async () => {
  const F = await import("./followup.ts"), { nextStep } = await import("../shared/channelflow.ts"), MIN = 60_000, t = make("lost", { reviews: 1, owner: false, reviewers: [ben.id] }), me = { id: ben.id, name: ben.name };
  await ends(t, { state: "done", note: "Done.", ...SAVED }); await until(() => asked.length === 1);
  const rev = t.board[0].flow.reviews ??= {}; rev[1] = { decisions: [], comments: [{ id: "ab".repeat(8), by: me, at: 1, text: "Off by one", file: "map.ts", line: 7, side: "after" }] };
  await channelFlow(log, t, { action: "review", card: "1", pass: false, text: "Wrong page" }, me); await until(() => asked.length === 2); expect(asked[1]!.prompt).toContain("map.ts:7 Benno: Off by one");
  chat.setCard(t, { id: "1", state: "review" }, YOU); expect(nextStep(t.board[0], t.channelRules)).toMatchObject({ kind: "changes", who: [{ id: ann.id }] }); await until(() => rested(t));
  const th = chat.kit.threads.get(t.board[0].flow.thread)! as any; th.turnList.at(-1).state = "stopped";
  F.followUp(log, Date.now() + 11 * MIN); await Bun.sleep(150); expect(asked).toHaveLength(2); F.followUp(log, Date.now() + 31 * MIN); await until(() => asked.length === 3); expect(asked[2]).toMatchObject({ to: ann.id }); expect(asked[2]!.prompt).toContain("Wrong page");
  // four rounds are enough: the person decides
  t.board[0].flow.revisions = [1, 2, 3, 4].map((no) => ({ ...t.board[0].flow.revisions[0], no })); rev[4] = { decisions: [{ by: me, at: 1, pass: false, text: "Still" }], comments: [] }; await until(() => rested(t));
  expect(F.due(t, t.board[0], Date.now() + 60 * MIN)).toMatchObject({ n: 2 }); F.followUp(log, Date.now() + 60 * MIN); await until(() => asked.length === 4); expect(asked[3]!.prompt).toContain("start nothing"); chat.del(log, t.id);
}, 20_000);

test("cards nobody has go to the coordinator once, in one message; one who leaves is none any more", async () => {
  const F = await import("./followup.ts"), t = make("loose"); chat.setCard(t, { title: "Second" }, YOU); for (const c of t.board) delete c.who;
  F.followUp(log, Date.now() + 3_600_000); await Bun.sleep(150); expect(asked).toHaveLength(0); // nobody coordinates
  expect(() => chat.setChannel(log, { thread: t.id, agents: [], lead: "00".repeat(8) })).toThrow("not in this channel"); chat.setChannel(log, { thread: t.id, agents: [], lead: ben.id });
  F.followUp(log, Date.now() + 3_600_000); await until(() => asked.length === 1); expect(asked[0]!.to).toBe(ben.id); expect(asked[0]!.prompt).toContain("#2 Second"); await until(() => rested(t));
  F.followUp(log, Date.now() + 9_000_000); await Bun.sleep(150); expect(asked).toHaveLength(1);
  desks.leaveConversation(t, ben.id); expect(t.lead).toBeUndefined(); chat.del(log, t.id);
}, 20_000);

test("boards that still have QA lose it, and nothing else", async () => {
  const { withoutQA } = await import("../shared/channel.ts"), t: any = { channelRules: { reviews: 1, qa: 2, owner: true, reviewers: ["a"], testers: ["b"] }, board: [{ id: "1", title: "x", state: "qa", at: 1, flow: { asked: { revision: 1, who: ["qa:b"] }, qaRuns: [], reviews: { 1: { comments: [], decisions: [{ by: { id: "a", name: "A" }, at: 1, kind: "review", pass: true, text: "ok" }, { by: { id: "b", name: "B" }, at: 1, kind: "qa", pass: false, text: "no" }] } } } }] };
  expect(withoutQA(t)).toBe(true); expect(t.channelRules).toEqual({ reviews: 1, owner: true, reviewers: ["a"] }); expect(t.board[0]).toEqual({ id: "1", title: "x", state: "review", at: 1, flow: { reviews: { 1: { comments: [], decisions: [{ by: { id: "a", name: "A" }, at: 1, pass: true, text: "ok" }] } } } }); expect(withoutQA(t)).toBe(false);
});

test("work starts with a title alone when one workspace is linked, and names the choice when there are more", async () => {
  const t = make("start"), by = { id: ann.id, name: ann.name }, coding = { agent: "claude-code" }, start = (x: object) => channelFlow(log, t, { action: "start", text: "Do it", ...x } as any, by, coding);
  await expect(start({ title: "New one", ws: "nowhere" })).rejects.toThrow('"app on Desk"'); expect(t.board).toHaveLength(1);
  await start({ title: "New one" }).catch(() => {}); expect(t.board.at(-1)).toMatchObject({ title: "New one", state: "doing", who: { id: ann.id }, flow: { active: { ws: "app" } } });
  t.channelWorkspaces.push({ name: "api", device: "Desk", dev: DEV, ws: "api" }); await expect(start({ title: "Third" })).rejects.toThrow("Say which workspace"); expect(t.board).toHaveLength(2);
  const look = await channelFlow(log, t, { action: "look", card: "1", offset: 0 }, by) as any; expect(look).toMatchObject({ card: "1", title: "Page the board", blockers: [] }); for (const c of t.board) delete c.flow; chat.del(log, t.id);
});

test("stopping or telling a worker that has ended says so, and somebody else's names whose it is", async () => {
  const t = make("over"), by = { id: ann.id, name: ann.name }, other = { id: ben.id, name: ben.name };
  expect(await channelFlow(log, t, { action: "stop", card: "1" }, by)).toMatchObject({ state: "ended", note: expect.stringContaining("already ended") });
  await expect(channelFlow(log, t, { action: "tell", card: "1", text: "x" }, by)).rejects.toThrow("already ended");
  t.board[0].flow = { active: { run: "ab".repeat(8), name: "app", device: "Desk", dev: DEV, ws: "app", by } };
  await expect(channelFlow(log, t, { action: "stop", card: "1" }, other)).rejects.toThrow("Annika's worker"); await expect(channelFlow(log, t, { action: "tell", card: "1", text: "x" }, other)).rejects.toThrow("only Annika"); delete t.board[0].flow; chat.del(log, t.id);
  const { workerNote } = await import("./channelrunner.ts"); expect(workerNote("Annika")).toContain("open none and ask nothing");
});

test("saying only that it was understood becomes a thumbs up", () => {
  const t = make("nods"), told = (prompt: string) => { const x: any = { id: (++n).toString(16).padStart(12, "0"), prompt, attachments: [], startedAt: Date.now(), endedAt: Date.now(), state: "done", quiet: true, blocks: [], rev: 0, message: { invited: [] } }; t.turnList.push(x); return x; };
  const answer = (fresh: any, text: string) => { const x: any = { id: "a", startedAt: Date.now(), blocks: [] }; places.begin(t, ann.id, [fresh], x); return places.onlyNods(t, x, ann.id, text); }, rule = told("Please use threads more");
  for (const s of ["Agreed. I’ll keep the main channel for decisions and move details into threads.", "Understood. Review requests go in the channel, never by DM. I’ve recorded it."]) expect(answer(rule, s)).toBe(true);
  for (const s of ["Agreed, but the review thread is closed.", "Understood. Should #3 move too?", "The build is red.", "Okay @Benno, your turn"]) expect(answer(rule, s)).toBe(false);
  expect(answer(told("Is the build green?"), "Yes, all of it.")).toBe(false); expect(answer(told("Annika, use threads"), "Understood.")).toBe(false); chat.del(log, t.id);
});

test("the guides and notes name only actions that exist", async () => {
  const { isSkill } = await import("./deskskills.ts"), { minds, cardWork } = await import("./bridge/index.ts"), { readFileSync } = await import("node:fs"), rooms = await import("./rooms.ts"), S = await import("./deskskills.ts");
  const root = rooms.roomOf(ann.id); mkdirSync(root, { recursive: true }); S.keepSkills(root); expect(isSkill("skills/work.md")).toBe(true);
  const guides = ["work", "chat", "threads", "show"].map((x) => readFileSync(join(root, `skills/${x}.md`), "utf8")).join("\n"), t = make("words"), role = S.deskRole(ann, "Desk", root, true), live = await channelFlow(log, t, { action: "skill" }, { id: ann.id, name: ann.name }) as any;
  const all = [guides, role, desks.readingNote(t, ann, []), live.tools.join("\n"), ...readFileSync(join(import.meta.dir, "handoff.ts"), "utf8").match(/work\.\w+ \{"/g)!].join("\n");
  const known = new Set([...minds, cardWork].flatMap((c) => c.actions.map((a) => `${c.id}.${a.name}`)));
  expect([...new Set([...all.matchAll(/(?<![\w./])(work|chat|helper|triggers|room)\.([a-z]+)\b(?!\.)/g)].map((m) => m[0]))].filter((x) => !known.has(x) && !/\.(ts|md)$/.test(x))).toEqual([]);
  expect(guides).toContain("work.review"); expect(role).toContain("work.start"); chat.del(log, t.id);
});

test("a card that waits for another cannot start; its owner is called once that is done", async () => {
  const F = await import("./followup.ts"), t = make("after"), A = { id: ann.id, name: ann.name }, B = { id: ben.id, name: ben.name };
  await chat.personsCard(log, { thread: t.id, title: "Style the pages", who: ben.id, after: ["1"] } as any); await Bun.sleep(150); expect(asked).toHaveLength(0); // not called for nothing
  await expect(channelFlow(log, t, { action: "start", card: "2", text: "Go" } as any, B, { agent: "codex" } as any)).rejects.toThrow('#2 waits for #1 "Page the board" (doing)');
  F.followUp(log, Date.now() + 9 * 60_000); await Bun.sleep(150); expect(asked).toHaveLength(0);
  await Bun.sleep(5); chat.setCard(t, { id: "1", state: "done" }, A); F.followUp(log, Date.now() + 1000); await until(() => asked.length === 1);
  expect(asked[0]!.to).toBe(ben.id); expect(asked[0]!.prompt).toContain('#2 "Style the pages" can start: #1 is done'); expect(asked[0]!.prompt).toContain("work.start"); chat.del(log, t.id);
}, 20_000);
