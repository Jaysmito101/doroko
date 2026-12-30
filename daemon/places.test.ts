import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANNEL_AGENT, CHANNEL_WS } from "../shared/channel.ts";
import { validPeerOp } from "../shared/peerops.ts";
import { validateRpc } from "../shared/rpc.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-places-"));
const was = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
process.env.XDG_CONFIG_HOME = tmp; process.env.LOCALAPPDATA = tmp;
const chat = await import("./agentchat.ts"), desks = await import("./desks.ts"), P = await import("./persona.ts"), places = await import("./places.ts"), { hooks } = await import("./chatstate.ts"), { team, asked } = await import("./team.ts"), { configDir } = await import("./paths.ts"), peers = await import("./peerruntime.ts");
mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ agents: { enabled: true, remoteMessages: true } }));
const log = { info() {}, warn() {}, error() {} } as any;
let ann: any, ben: any, carla: any, n = 0;
beforeAll(() => {
  hooks.desks = desks as any; P.setSettings({ enabled: true, updatedAt: Date.now() });
  [ann, ben, carla] = ["Annika", "Benno", "Carla"].map((name) => { const p = P.create({ name, voice: "calm", work: ["maps"], field: "maps" }, "you"); P.setHome(p.id, "elsewhere"); return P.get(p.id)!; });
});
afterAll(() => { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

const channel = (name: string, who = [ann, ben, carla]) => chat.kit.threads.get(chat.createChannel(log, { name, agents: who.map((p) => p.id) }).id)! as any;
const id = () => (++n).toString(16).padStart(12, "0"), text = (t: string) => ({ k: "text", text: t });
const says = (t: any, p: any, words: string) => { const now = Date.now() + n, x: any = { id: id(), prompt: "", attachments: [], startedAt: now, endedAt: now, state: "done", via: "round", guest: true, persona: { id: p.id, name: p.name, emoji: "", hue: 0, v: 1 }, blocks: [text(words)], rev: ++t.rev }; t.turnList.push(x); t.updatedAt = now; return x; };
const person = (t: any, words: string) => { const now = Date.now() + n, x: any = { id: id(), prompt: words, attachments: [], startedAt: now, endedAt: now, state: "done", quiet: true, blocks: [], rev: ++t.rev, message: { invited: [] } }; t.turnList.push(x); t.updatedAt = now; return x; };
/** `p` read `fresh` and answers with these words: where they end up. */
const answers = (t: any, p: any, fresh: any[], words: string) => {
  const x: any = { id: id(), prompt: "", attachments: [], startedAt: Date.now() + n, endedAt: Date.now() + n, state: "done", via: "round", guest: true, participating: true, persona: { id: p.id, name: p.name }, blocks: [text(words)], rev: ++t.rev };
  places.begin(t, p.id, fresh, x); t.turnList.push(x); const at = places.placeReply(log, t, x, { id: p.id, name: p.name }); return { at: at.t, words: at.turn.blocks.map((b: any) => b.text).join(""), left: x.blocks.length };
};
const seats = (t: any) => Object.keys(t.attendance ?? {}).filter((x) => !t.attendance[x].once).sort(), as = (p: any, t: any) => team(log, t, () => "ffffffffffff", { persona: p.id, name: p.name, left: 0 });

test("an answer to the person stays in the channel; agents answering each other go to the thread of that message", () => {
  const t = channel("placing"), ask = person(t, "How do we page the board?"), one = says(t, ann, "By cursor, I think.");
  expect(answers(t, ben, [ask, one], "Agreed, by cursor.")).toMatchObject({ at: t, left: 1 });
  const moved = answers(t, ben, [one], "A cursor breaks when cards move."); expect(moved.at.branch).toMatchObject({ parent: t.id, turn: one.id }); expect(moved).toMatchObject({ words: "A cursor breaks when cards move.", left: 0 }); expect(seats(moved.at)).toEqual([ann.id, ben.id].sort());
  const two = says(t, ben, "Unrelated: the build is red."); expect(answers(t, carla, [one, two], "Same view.").at.id).toBe(moved.at.id); // where that already goes on
  const three = says(t, ben, "@Annika can you look at the build?"); expect(answers(t, ann, [two, three], "On it.").at.branch?.turn).toBe(three.id);
  expect(answers(t, ben, [three], "CHANNEL: We page by cursor.")).toMatchObject({ at: t, words: "We page by cursor." }); expect(answers(t, ben, [ask], `THREAD ${moved.at.id}: and here is why`)).toMatchObject({ at: moved.at, words: "and here is why" });
  expect(answers(moved.at, ann, [], "Fine by me.").at).toBe(moved.at); expect(answers(moved.at, ann, [], "**CHANNEL:** Settled: cursor.")).toMatchObject({ at: t, words: "Settled: cursor." });
  expect(places.addressed("Thread: the old one is closed")).toBeUndefined(); expect(places.addressed("CHANNEL plans")).toBeUndefined();
  const late: any = { id: id(), startedAt: Date.now() - 5, blocks: [] }; places.begin(t, carla.id, [three], late); expect(places.quietHere(t, late)).toBe(true); person(t, "Wait"); expect(places.quietHere(t, late)).toBe(false); // the person wrote since
  chat.del(log, t.id);
});

test("a held answer to the person still goes to the channel when it is written again", () => {
  const t = channel("held"), ask = person(t, "Tabs or spaces?"), seen = desks.replyContext(t), x: any = { id: id(), blocks: [], startedAt: 1 };
  places.begin(t, ann.id, [ask], x); const other = says(t, ben, "Spaces."); expect(desks.holdStaleReply(t, ann.id, seen, [text("Tabs.")] as any, x)).toBe(true);
  expect(desks.owesPerson(t, ann.id)).toBe(true); expect(places.placeNote(t, ann.id, [other])).toContain("Your reply is posted in the channel."); expect(answers(t, ann, [other], "Spaces, then.").at).toBe(t);
  expect(places.placeNote(t, carla.id, [other])).toContain("not in the channel"); chat.del(log, t.id);
});

test("the map says where one is, what is open, who is in it and what is unread", () => {
  const t = channel("map"), ask = person(t, "Plan the release"), a = answers(t, ann, [ask], "THREAD: Which branch?").at as any, b = answers(t, ben, [says(t, carla, "The docs are old.")], "I update them.").at as any;
  says(a, carla, "main"); const top = places.mapOf(t, ann.id); expect(top).toContain("You are here: #map (the channel itself)."); expect(top).toContain(`- ${a.id} "Plan the release" (you are in it): under a message of the person, 2 messages`); expect(top).toContain("1 unread for you"); expect(top).toContain("Latest, Carla: main"); expect(top).toContain(`- ${b.id} "The docs are old."`);
  expect(top.indexOf(a.id)).toBeLessThan(top.indexOf(b.id)); const inside = places.mapOf(b, ann.id); expect(inside).toContain('You are here: #map > "The docs are old." (a thread)'); expect(inside).toContain("<- you are here");
  expect(places.placeNote({ ...t, desk: { persona: ann.id } } as any, ann.id, [])).toBe(""); // direct messages have none
  for (let i = 0; i < 3; i++) says(t, ben, `Point ${i}`); expect(places.placeNote(t, ann.id, [])).toContain("take that to one thread now"); chat.del(log, t.id);
});

test("threads are opened with a title, not twice on one topic, and closed with a result", async () => {
  const t = channel("topics"); person(t, "Discuss the board limits first"); const of = (r: any) => chat.kit.threads.get(r.thread)! as any;
  const one = of(await as(ann, t).post({ where: "thread", title: "Board paging: scope and limits", message: "@Benno what is the most we show?" })); expect(one.title).toBe("↳ Board paging: scope and limits"); expect(seats(one)).toEqual([ann.id, ben.id].sort());
  says(t, carla, "The header is off too."); await expect(as(carla, t).post({ where: "thread", title: "Limits of board paging", message: "x" })).rejects.toThrow(one.id); expect(of(await as(carla, t).post({ where: "thread", title: "Limits of board paging", message: "x", another: true })).id).not.toBe(one.id);
  const busy = as(ben, t); for (let i = 0; i < 3; i++) { says(t, carla, `Thing ${i}`); await busy.post({ where: "thread", title: `Subject${i} alpha${i}`, message: "x" }); } says(t, carla, "Thing 4"); expect(places.openThreads(t).filter((x) => x.branch!.turn === one.branch.turn).map((x) => x.title)).toEqual([one.title, "↳ Limits of board paging"]); await expect(busy.post({ where: "thread", title: "Zebra crossing", message: "x" })).rejects.toThrow("at most 3");
  expect(await as(ann, t).threads({})).toContain(one.id); expect(await as(ann, t).threads({ search: "most we show" })).toContain(one.id); await expect(as(ann, t).post({ where: "channel", message: "x" })).rejects.toThrow('"CHANNEL:"');
  const mine: any = { id: id(), state: "running", participating: true, blocks: [], startedAt: Date.now(), endedAt: 0, attachments: [], prompt: "", rev: 1, guest: true, persona: { id: ben.id, name: "Benno" } }; one.turnList.push(mine);
  expect(await asked(as(ben, one), { do: "threads", input: { resolve: true, result: "We show 50 per column." } })).toContain("as soon as nobody"); expect(t.turnList.at(-1).blocks[0].text).toBe(`We show 50 per column.\n\n[Board paging: scope and limits](doroko-chat:${CHANNEL_WS}/${one.id})`); expect(one.resolved).toBeUndefined();
  mine.state = "done"; mine.quiet = true; mine.endedAt = Date.now(); expect(places.closeSettled(log, one)).toBe(true); expect(one.resolved).toBeDefined(); expect(places.mapOf(t, ann.id)).not.toContain(one.id);
  const yours = chat.kit.threads.get(chat.branch(log, t.id, t.turnList.at(-1).id).id)!; await expect(as(ann, yours).threads({ resolve: true })).rejects.toThrow("only they"); await expect(asked(as(ben, one), { do: "threads", input: { resolve: "yes" } })).rejects.toThrow("invalid");
  chat.del(log, t.id);
});

test("the person is heard in a thread of the agents: by all, by the one they name, and by one that works elsewhere", () => {
  const t = channel("heard"), one = says(t, ann, "By cursor."), th = answers(t, ben, [one], "Why?").at as any; desks.bringGuests(th); expect(Object.keys(th.attendance)).not.toContain(carla.id);
  person(th, "What do you all think?"); desks.bringGuests(th); expect(th.attendance[carla.id]).toMatchObject({ once: true }); expect(desks.votersIn(th)).not.toContain(carla.id);
  desks.seatIn(th, [carla.id]); expect(th.attendance[carla.id].once).toBeUndefined();
  const seen = desks.replyContext(t), call = person(th, "Benno, stop that"); expect(desks.conversationUpdates(t, ann.id, 0, seen).text).toBe("");
  const far = desks.conversationUpdates(t, ben.id, 0, seen, []); expect(far.ids).toEqual([call.id]); expect(far.text).toContain("Benno, stop that"); expect(far.text).toContain(`chat.send {"to": "${th.id}"`); expect(far.text).toContain("What do you all think?");
  expect(desks.conversationUpdates(t, ben.id, 0, seen, [call.id]).text).toBe(""); const again = person(th, "Benno, now"); expect(desks.conversationUpdates(t, ben.id, 0, seen).text).toContain("Benno, now"); expect(desks.conversationUpdates(t, ben.id, 0, seen).text).toBe(""); expect(again.reads).toBeUndefined(); // it still reads the thread itself
  chat.del(log, t.id);
});

test("the person moves a message to a thread", () => {
  const t = channel("moving"), ask = person(t, "Hello"), one = says(t, ann, "By cursor."), two = says(t, ben, "Breaks when cards move."), mv = (x: any, to?: string) => places.moveMessage(log, t.id, x.id, to);
  const { thread } = mv(two), th = chat.kit.threads.get(thread)! as any; expect(th.branch.turn).toBe(one.id); expect(th.turnList.at(-1).blocks[0].text).toBe("Breaks when cards move."); expect(two).toMatchObject({ blocks: [], quiet: true });
  expect(() => mv(one)).toThrow("thread of its own"); expect(() => mv(ask)).toThrow("of an agent"); expect(() => mv(two)).toThrow("of an agent"); const three = says(t, carla, "Me too"); expect(mv(three, thread)).toEqual({ thread }); expect(seats(th)).toContain(carla.id); expect(() => mv(says(t, carla, "x"), "00".repeat(8))).toThrow("not another thread");
  expect(validateRpc("chat.move" as any, { thread, turn: one.id } as any) as any).toEqual({ thread, turn: one.id }); expect(validateRpc("chat.move" as any, { thread, turn: one.id, to: "../x" } as any)).toBeNull(); chat.del(log, t.id);
});

test("the whole way: agents on another device read a channel, and their talk ends up in a thread", async () => {
  const t = channel("whole way", [ann, ben]), jobs = new Map<string, any>(); let k = 0; const prompts: any[] = [];
  const link = spyOn(peers, "node").mockReturnValue({ connect: async () => ({ call: async (raw: unknown) => {
    const op = validPeerOp(JSON.parse(JSON.stringify(raw))) as any; if (!op) throw new Error("invalid request");
    if (op.q === "call") { const job = (++k).toString(16).padStart(16, "0"); prompts.push(op); jobs.set(job, op); return { job }; }
    const c = jobs.get(op.job), first = c.persona === ann.id && c.prompt.includes("The person's last message is for the whole"), reply = first ? "By cursor." : c.persona === ben.id && c.prompt.includes("not in the channel") ? "A cursor breaks when cards move." : "(no reply)";
    return { state: op.q === "stop" ? "stopped" : "done", blocks: [text(reply)] };
  } }) } as any);
  try {
    t.attendance = { [ann.id]: { until: 0 } }; await chat.converse(log, { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: t.id, prompt: "How do we page?", participate: true });
    const until = async (f: () => unknown) => { for (let i = 0; i < 300 && !f(); i++) await Bun.sleep(20); expect(f()).toBeTruthy(); }, heard = () => t.turnList.filter(desks.exchangeMessage).map((x: any) => x.blocks[0]?.text ?? x.prompt);
    await until(() => heard().length === 2); expect(heard()).toEqual(["How do we page?", "By cursor."]);
    t.attendance[ben.id] = { until: 0, read: t.turnList.find((x: any) => x.prompt).id }; desks.checkConversation(log, t, 100);
    const thread = () => chat.kit.familyThreads(t)[1] as any; await until(() => thread()?.turnList.some((x: any) => x.blocks[0]?.text === "A cursor breaks when cards move."));
    expect(heard()).toEqual(["How do we page?", "By cursor."]); // the channel stays as it was
    await until(() => prompts.some((p) => p.thread === thread().id && p.persona === ann.id)); expect(prompts.find((p) => p.thread === thread().id).prompt).toContain("Your reply is posted in this thread");
  } finally { desks.stopIn(log, t.id); await Bun.sleep(900); link.mockRestore(); chat.del(log, t.id); }
}, 20_000);
