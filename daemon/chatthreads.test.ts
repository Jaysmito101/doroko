import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point the device's config folder at a temp folder on every platform BEFORE the module reads it.
// NOTE: agents.test.ts needs to be the first file to import agents.ts (it reads the home folder at import time) and its own env set up.
// This file is named so that it sorts after it; it also restores the environment when it is done.
const tmp = mkdtempSync(join(tmpdir(), "doroko-chat-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});
const { configDir } = await import("./paths.ts");
const chat = await import("./agentchat.ts");
const log = { info() {}, warn() {}, error() {} } as any;

const threadsDir = join(configDir(), "agent-threads"), uploadsDir = join(configDir(), "agent-uploads");
mkdirSync(threadsDir, { recursive: true }); mkdirSync(uploadsDir, { recursive: true });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const thread = (id: string, over: any = {}) => ({
  id, agent: "claude-code", ws: "w1", title: "t " + id, createdAt: 1, updatedAt: 2, turns: 1, running: false, rev: 3,
  turnList: [{ id: "t1", prompt: "hi", attachments: [], startedAt: 1, endedAt: 2, state: "done", blocks: [{ k: "text", text: "hello" }], rev: 3 }], ...over,
});
const put = (id: string, t: any) => writeFileSync(join(threadsDir, id + ".json"), typeof t === "string" ? t : JSON.stringify(t));

const RUNNING = "aaaaaaaaaaaaaaaa", DONE = "bbbbbbbbbbbbbbbb", CORRUPT = "cccccccccccccccc", MISMATCH = "dddddddddddddddd", ATT = "eeeeeeeeeeeeeeee";
put(RUNNING, thread(RUNNING, { running: true, turnList: [{ ...thread(RUNNING).turnList[0], state: "running", endedAt: 0, blocks: [{ k: "text", text: "partial" }] }] }));
put(DONE, thread(DONE, { turnList: [{ ...thread(DONE).turnList[0], attachments: [{ id: ATT, name: "image-1.png", mime: "image/png", size: PNG.length }] }] }));
const STEP = "8888888888888888", STEP_IMG = "8989898989898989";
put(STEP, thread(STEP, { ws: "w3", turnList: [{ ...thread(STEP).turnList[0], blocks: [{ k: "tool", id: "x", name: "Read", input: "{}", status: "ok", output: "", images: [{ id: STEP_IMG, mime: "image/png", size: PNG.length }] }] }] }));
writeFileSync(join(uploadsDir, STEP_IMG + ".png"), PNG);
put(CORRUPT, "{ this is not json");
put(MISMATCH, thread("ffffffffffffffff")); // the file name and the id inside disagree
const QUEUED = "9a9a9a9a9a9a9a9a", Q1 = "0000000000000001", Q2 = "0000000000000002", Q3 = "0000000000000003";
put(QUEUED, thread(QUEUED, { queue: [Q1, Q2, Q3].map((id, i) => ({ id, prompt: "message " + (i + 1), at: i, ...(i === 1 ? { images: [ATT] } : {}) })) }));
const LIMITED = "7777777777777777", now = Date.now();
put(LIMITED, thread(LIMITED, { ws: "limits", updatedAt: now, turnList: [{ ...thread(LIMITED).turnList[0], state: "error", endedAt: now,
  blocks: [{ k: "error", text: "You've hit your 5-hour limit · resets in 3 hours" }] }] }));
const PARENT = "7a7a7a7a7a7a7a7a";
put(PARENT, thread(PARENT, { title: "Auth work", turnList: [
  { id: "aaaaaaaaaaa1", prompt: "first question", attachments: [], startedAt: 1, endedAt: 2, state: "done", blocks: [{ k: "text", text: "first answer" }], rev: 1 },
  { id: "aaaaaaaaaaa2", prompt: "second question", attachments: [], startedAt: 3, endedAt: 4, state: "done", blocks: [{ k: "text", text: "second answer" }], rev: 2 },
] }));
// a conversation with a thread, and a thread of that thread; only the innermost was active lately
const NEST = ["6a6a6a6a6a6a6a6a", "6b6b6b6b6b6b6b6b", "6c6c6c6c6c6c6c6c"] as const;
NEST.forEach((id, i) => put(id, thread(id, { ws: "w2", title: "level " + i, updatedAt: i === 2 ? Date.now() : 2, turnList: [{ ...thread(id).turnList[0], id: "bbbbbbbbbbb" + i }],
  ...(i ? { branch: { parent: NEST[i - 1], turn: "bbbbbbbbbbb" + (i - 1), n: 1, title: "level " + (i - 1), at: 1 }, branchCtx: { file: join(tmp, "ctx-" + i + ".md"), briefed: true } } : {}) })));
writeFileSync(join(uploadsDir, ATT + ".png"), PNG);
writeFileSync(join(uploadsDir, "1111111111111111.png"), PNG); // never attached

describe("saved conversations", () => {
  test("a turn that was running when the device went down is closed off as failed, never left 'answering' forever", () => {
    const r = chat.poll(RUNNING, 0);
    expect(r.thread.running).toBe(false);
    expect(r.turns[0]!.state).toBe("error");
    expect(r.turns[0]!.endedAt).toBeGreaterThan(0);
    expect(r.turns[0]!.blocks.map((b) => b.k)).toEqual(["text", "error"]); // what had arrived is kept, then the reason
  });
  test("after a restart a client that saw the reply running notices it ended: its revision moves on, the fix is saved, and polls carry the boot", () => {
    const r = chat.poll(RUNNING, 3); // the revision the client had cached before the restart
    expect(r.turns.length).toBe(1);
    expect(r.turns[0]!.rev).toBeGreaterThan(3);
    expect(typeof r.boot).toBe("string");
    expect(chat.poll(DONE, 0).boot).toBe(r.boot); // one boot per daemon run
    const disk = JSON.parse(readFileSync(join(threadsDir, RUNNING + ".json"), "utf8"));
    expect(disk.running).toBe(false); expect(disk.turnList[0].state).toBe("error");
  });
  test("a corrupt file or one whose id does not match its name is skipped, not fatal", () => {
    const ids = chat.list().map((t) => t.id).sort();
    expect(ids).toEqual([STEP, RUNNING, DONE, QUEUED, LIMITED, PARENT, ...NEST].sort());
  });
  test("listing is newest first and can be limited to one workspace", () => {
    expect(chat.list("w1").length).toBe(4);
    expect(chat.list("other").length).toBe(0);
  });
  test("polling with the current revision returns no turns", () => {
    const first = chat.poll(DONE, 0);
    expect(first.turns.length).toBe(1);
    expect(chat.poll(DONE, first.rev).turns.length).toBe(0);
  });
  test("rename is saved to disk, and unknown threads are refused", () => {
    expect(chat.rename(DONE, "Better name").title).toBe("Better name");
    expect(JSON.parse(readFileSync(join(threadsDir, DONE + ".json"), "utf8")).title).toBe("Better name");
    expect(() => chat.rename("9999999999999999", "x")).toThrow(/unknown thread/);
  });
});

test("a pending continuation is saved, recovered and cancellable without sending another message", () => {
  const disk = () => JSON.parse(readFileSync(join(threadsDir, LIMITED + ".json"), "utf8"));
  expect(chat.poll(LIMITED, 0).thread.autoContinue).toBeUndefined();
  const wait = chat.setAutoContinue(log, LIMITED, true).limitWait;
  expect(wait).toEqual({ kind: "reset", turn: "t1", at: now + 3 * 3600_000 + 5000 });
  expect(disk().limitWait).toEqual(wait);
  chat.recoverContinuations(log);
  expect(chat.poll(LIMITED, 0).thread.limitWait).toEqual(wait);
  expect(() => chat.setResolved(LIMITED, true)).toThrow(/stop/);
  expect(chat.stop(log, LIMITED).limitWait).toBeUndefined();
  expect(disk().autoContinue).toBeUndefined();
  expect(disk().limitWait).toBeUndefined();
  expect(disk().turnList).toHaveLength(1);
  chat.setAutoContinue(log, LIMITED, true);
  chat.handedOver(log, LIMITED, { ws: "w2", dev: "d2", device: "two", thread: "abcdef0000000000", agent: "codex" }, false);
  const moved = chat.poll(LIMITED, 0).thread;
  expect(moved.limitWait).toBeUndefined();
  expect(moved.autoContinue).toBeUndefined();
  chat.del(log, LIMITED);
});

describe("attached images", () => {
  test("only images that belong to a conversation can be fetched", () => {
    expect(chat.image(ATT).mime).toBe("image/png");
    expect(() => chat.image("1111111111111111")).toThrow(/unknown image/);
    expect(() => chat.image("../../etc/passwd")).toThrow(/bad image id/);
  });
  test("uploads that were never attached are removed after an hour, attached ones never", () => {
    expect(chat.pruneUploads(Date.now())).toBe(0); // too fresh
    expect(existsSync(join(uploadsDir, "1111111111111111.png"))).toBe(true);
    expect(chat.pruneUploads(Date.now() + 2 * 3600_000)).toBe(1);
    expect(existsSync(join(uploadsDir, "1111111111111111.png"))).toBe(false);
    expect(existsSync(join(uploadsDir, ATT + ".png"))).toBe(true);
  });
  test("an upload rejects bytes that are not an image, whatever they claim", () => {
    const data = Buffer.from("MZ this is an executable pretending to be a picture").toString("base64");
    expect(() => chat.upload("2222222222222222", 0, 1, data)).toThrow(/not a png/);
    expect(existsSync(join(uploadsDir, "2222222222222222.png"))).toBe(false);
  });
});

describe("the message queue", () => {
  const order = () => chat.list().find((t) => t.id === QUEUED)!.queued!.map((q) => q.id);
  test("a waiting message can be moved anywhere in line, and a move past the end puts it last", () => {
    expect(chat.moveQueued(QUEUED, Q3, 0).queued!.map((q) => q.id)).toEqual([Q3, Q1, Q2]);
    chat.moveQueued(QUEUED, Q3, 99);
    expect(order()).toEqual([Q1, Q2, Q3]);
    expect(JSON.parse(readFileSync(join(threadsDir, QUEUED + ".json"), "utf8")).queue.map((q: any) => q.id)).toEqual([Q1, Q2, Q3]);
  });
  test("editing changes only the text: its images stay attached", () => {
    const q = chat.editQueued(QUEUED, Q2, "changed").queued!.find((x) => x.id === Q2)!;
    expect(q.prompt).toBe("changed");
    expect(q.images).toBe(1);
  });
  test("a message that already left the queue cannot be edited or moved", () => {
    expect(() => chat.editQueued(QUEUED, "0000000000000009", "x")).toThrow(/no longer waiting/);
    expect(() => chat.moveQueued(QUEUED, "0000000000000009", 0)).toThrow(/no longer waiting/);
    expect(order()).toEqual([Q1, Q2, Q3]);
  });
});

describe("handing over", () => {
  test("the export keeps pasted images on their turns and lists them for the dashboard to copy", () => {
    const exp = chat.exportThread(DONE);
    expect(exp.images).toEqual([ATT]);
    const bundle = JSON.parse(Buffer.from(exp.bundle, "base64").toString("utf8"));
    expect(bundle.turns[0].attachments.map((a: any) => a.id)).toEqual([ATT]);
  });
});

describe("side threads", () => {
  test("a thread gets a pointer and an index, not the whole conversation; the parent lists it", () => {
    const t = chat.branch(log, PARENT, "aaaaaaaaaaa1");
    expect(t.branch).toMatchObject({ parent: PARENT, turn: "aaaaaaaaaaa1", n: 1, title: "Auth work" });
    expect(t.turns).toBe(0);
    expect(chat.poll(t.id, 0).thread.branchOrigin).toMatchObject({ text: "first answer" });
    const ctx = readFileSync(join(configDir(), "handovers", `thread-${t.id}.md`), "utf8");
    expect(ctx).toContain("first question"); expect(ctx).toContain("first answer");
    expect(ctx).not.toContain("second question"); // the parent's later turns are not the thread's context
    expect(ctx.startsWith('# Index of "Auth work" up to reply 1\n\n1. You: first question → first answer')).toBe(true); // an index first, the full text below it
    const parent = chat.list().find((x) => x.id === PARENT)!;
    expect(parent.threads?.map((k) => [k.id, k.turn])).toEqual([[t.id, "aaaaaaaaaaa1"]]); // (checked before the sibling below is opened)
    expect(chat.branch(log, PARENT, "aaaaaaaaaaa1").id).toBe(t.id); // one thread per reply: asking again opens the same one
    // a family: the conversation, its threads, and threads of the same conversation; nothing else
    const sib = chat.branch(log, PARENT, "aaaaaaaaaaa2");
    expect([chat.sameFamily(PARENT, t.id), chat.sameFamily(t.id, PARENT), chat.sameFamily(t.id, sib.id)]).toEqual([true, true, true]);
    expect([chat.sameFamily(PARENT, DONE), chat.sameFamily(t.id, DONE), chat.sameFamily(PARENT, PARENT)]).toEqual([false, false, false]);
  });
  test("a thread from the person's message opens with that message even while the reply is running", () => {
    const parent = chat.kit.threads.get(PARENT)!;
    const original = parent.turnList[0]!;
    const state = original.state;
    original.state = "running";
    try {
      const child = chat.branch(log, PARENT, original.id, undefined, "ask");
      expect(child.branch).toMatchObject({ parent: PARENT, turn: original.id, on: "ask" });
      expect(chat.poll(child.id, 0)).toMatchObject({ turns: [], thread: { branchOrigin: { name: "You", text: "first question", attachments: original.attachments } } });
      expect(readFileSync(join(configDir(), "handovers", `thread-${child.id}.md`), "utf8")).not.toContain("first answer");
      expect(chat.branch(log, PARENT, original.id, undefined, "ask").id).toBe(child.id);
      chat.del(log, child.id);
    } finally { original.state = state; }
  });
  test("side threads nest to any depth: one family, activity counts all the way up, and deleting takes everything below", () => {
    const get = (id: string) => chat.list().find((x) => x.id === id)!;
    const [top, mid, low] = NEST;
    const deep = chat.branch(log, low, "bbbbbbbbbbb2");
    expect(deep.branch).toMatchObject({ parent: low, n: 1, title: "level 2" });
    const ctx = readFileSync(join(configDir(), "handovers", `thread-${deep.id}.md`), "utf8");
    expect(ctx).toContain('itself a side thread, opened from reply 1 of "level 1", id ' + mid); // where to look further up
    expect([chat.sameFamily(top, deep.id), chat.sameFamily(deep.id, mid), chat.sameFamily(deep.id, PARENT)]).toEqual([true, true, false]);
    const sib = chat.branch(log, mid, "bbbbbbbbbbb1"); // the reply already has `low`
    expect(sib.id).toBe(low);
    // the same tree from any of its conversations, parents first; a search says which reply matched
    const tree = chat.tree(deep.id);
    expect(tree).toEqual(chat.tree(top));
    expect(tree.nodes.map((n) => [n.id, n.depth, n.parent])).toEqual([[top, 0, undefined], [mid, 1, top], [low, 2, mid], [deep.id, 3, low]]);
    expect(tree.nodes[1]).toMatchObject({ at: expect.any(Number), people: [{ id: "agent" }] }); // who wrote in it
    expect(chat.threadTitle("Update: `projs` is empty, so the **network** triage had no target. I kept [#2](x) for the paused trace")).toBe("Update: projs is empty, so the network triage had no target. I kept #2 for…"); expect(chat.threadTitle("Tiles")).toBe("Tiles");
    expect(get(low).family).toBe(3);
    expect(chat.tree(top, "HELLO").nodes.map((n) => n.hits?.map((h) => h.reply))).toEqual([[1], [1], [1], undefined]);
    expect(chat.tree(top, "level 1").nodes.filter((n) => n.match).map((n) => n.id)).toEqual([mid]);
    expect(chat.transcriptOf(mid, 1, 1, 5000)).toContain("hello");
    expect(() => chat.transcriptOf(mid, 2, 2, 5000)).toThrow(/1 finished/);
    // notes are kept with the main conversation, whoever shares them; the same title replaces
    chat.share(log, deep.id, "Port", "it is 8080"); chat.share(log, deep.id, "port", "it is 9090"); chat.share(log, mid, "Schema", "v2");
    expect(chat.tree(low).notes.map((n) => [n.from, n.text])).toEqual([[mid, "v2"], [deep.id, "it is 9090"]]);
    chat.unshare(low, chat.tree(low).notes[0]!.id);
    expect(chat.tree(top).notes.map((n) => n.title)).toEqual(["port"]);
    expect(chat.tree(PARENT).notes).toEqual([]);
    expect(get(top).threads!.map((k) => k.id)).toEqual([mid]); // each lists its own
    expect([top, mid, low].map((id) => get(id).resolved)).toEqual([undefined, undefined, undefined]); // quiet themselves, but not below
    chat.del(log, mid);
    expect([mid, low, deep.id].some((id) => chat.exists(id))).toBe(false);
    expect(get(top).resolved).toMatchObject({ auto: true });
  });
  test("resolving puts a conversation away and reopening brings it back; a quiet week resolves it, unless a side thread moved", () => {
    const get = (id: string) => chat.list().find((x) => x.id === id)!;
    expect(get(DONE).resolved).toMatchObject({ auto: true }); // last active in 1970
    const before = get(DONE).updatedAt;
    expect(chat.setResolved(DONE, false).resolved).toBeUndefined();
    expect(get(DONE).updatedAt).toBe(before); // reopening does not pretend something happened in it
    expect(chat.setResolved(DONE, true).resolved).toEqual({ at: expect.any(Number) });
    expect(JSON.parse(readFileSync(join(threadsDir, DONE + ".json"), "utf8")).resolved.at).toBeGreaterThan(0);
    const kid = get(PARENT).threads![0]!.id;
    expect(get(PARENT).resolved).toBeUndefined(); // its side threads were just opened
    chat.setResolved(kid, true);
    expect(get(PARENT).threads!.find((k) => k.id === kid)!.resolved).toBeDefined();
    expect(get(PARENT).resolved).toBeUndefined();
    expect(() => chat.setResolved("9999999999999999", true)).toThrow(/unknown thread/);
  });
  test("deleting a conversation deletes its side threads and their context files", () => {
    const kids = chat.list().find((x) => x.id === PARENT)!.threads!.map((k) => k.id);
    chat.del(log, PARENT);
    for (const id of kids) { expect(chat.list().some((x) => x.id === id)).toBe(false); expect(existsSync(join(configDir(), "handovers", `thread-${id}.md`))).toBe(false); }
  });
});

describe("deleting", () => {
  test("removes the conversation, its file and its images, and nothing else", () => {
    chat.del(log, DONE);
    expect(existsSync(join(threadsDir, DONE + ".json"))).toBe(false);
    expect(existsSync(join(uploadsDir, ATT + ".png"))).toBe(false);
    expect(() => chat.poll(DONE, 0)).toThrow(/unknown thread/);
    expect(existsSync(join(threadsDir, RUNNING + ".json"))).toBe(true);
  });
});

test("old threads: Claude's running session total becomes each turn's own cost", () => {
  const t: any = { agent: "claude-code", turnList: [{ usage: { input: 1, output: 1, cost: 35 } }, { usage: { input: 1, output: 1 } }, { usage: { input: 1, output: 1, cost: 48.6 } }, { usage: { input: 1, output: 1, cost: 49.05 } }, { usage: { input: 1, output: 1, cost: 2 } }] };
  chat.perTurnCosts(t);
  expect(t.turnList.map((x: any) => x.usage.cost === undefined ? undefined : Math.round(x.usage.cost * 100) / 100)).toEqual([35, undefined, 13.6, 0.45, 2]);
  expect(t.sessionCost).toBe(2);
});

test("a shared review downloads after helper deletion and expires with the last reply", () => {
  const body = Buffer.from("# Review\nTest findings");
  const saved = chat.saveMedia(body, "review.md");
  const helper = "1212121212121212", reply = "3434343434343434";
  for (const id of [helper, reply]) {
    chat.kit.threads.set(id, thread(id, { turnList: [{ ...thread(id).turnList[0], blocks: [{ k: "media", ...saved }] }] }));
  }
  chat.del(log, helper);
  chat.pruneUploads(Date.now() + 86_400_000);
  expect(chat.media(saved.id, 2)).toMatchObject({ kind: "document", data: body.subarray(2).toString("base64") });
  chat.del(log, reply);
  expect(existsSync(join(uploadsDir, saved.id + ".document"))).toBe(false);
});

test("a picture a tool returned is served, and survives the cleanup", () => {
  const file = join(uploadsDir, STEP_IMG + ".png");
  expect(chat.media(STEP_IMG)).toMatchObject({ kind: "image", mime: "image/png", data: PNG.toString("base64") });
  chat.pruneUploads(Date.now() + 40 * 86_400_000);
  expect(existsSync(file)).toBe(true);
});
test("deleting a conversation deletes the pictures its tools returned", () => {
  chat.del(log, STEP);
  expect(existsSync(join(uploadsDir, STEP_IMG + ".png"))).toBe(false);
  expect(() => chat.media(STEP_IMG)).toThrow("unknown");
});

test("an agent reads queued and mid-reply messages, not what agents wrote by themselves", () => {
  const turn = (n: number, prompt: string, text: string, over: any = {}) => ({ id: "ccccccccccc" + n, prompt, attachments: [], startedAt: n, endedAt: n, state: "done", blocks: [{ k: "text", text }], rev: n, ...over });
  const aside = (n: number, text: string, persona = "p1") => turn(n, "", text, { via: "persona", persona: { id: persona, name: "Zib" } });
  const t = thread("5e5e5e5e5e5e5e5e", { turnList: [turn(1, "plain ask", "a1"), turn(2, "queued ask", "a2", { via: "queue" }), turn(3, "steered ask", "a3", { via: "steer" }), turn(4, "summarise", "a4", { via: "compact" }),
    aside(5, "beige header"), aside(6, "someone else", "p2"), ...[7, 8, 9, 10, 11].map((n) => aside(n, "note " + n))] }) as any;
  const text = chat.chatText(t);
  for (const s of ["plain ask", "queued ask", "a2", "steered ask", "a3"]) expect(text).toContain(s);
  for (const s of ["summarise", "beige header"]) expect(text).not.toContain(s);
});

test("a round: those waiting go first, a reply can call on someone who takes part, and nobody calls on themselves", () => {
  const here = [{ id: "h", name: "Zib Farrow" }, { id: "a", name: "Ada" }, { id: "b", name: "Bo" }];
  expect(chat.nextSeats("I disagree. @Bo, does it hold?", [], "a", "h", here)).toEqual(["b"]);
  expect(chat.nextSeats("@Zib-Farrow, and @Bo again", ["b"], "a", "h", here)).toEqual(["b", ""]); // "": the thread's own agent
  expect(chat.nextSeats("As I, @Ada, said; @Stranger; `@Bo`\n```\n@Bo\n```", [], "a", "h", here)).toEqual([]);
});

test("what was said in a thread names who said it, keeps the newest, and shows a round's message once", () => {
  const turn = (n: number, prompt: string, text: string, over: any = {}) => ({ id: "ddddddddddd" + n, prompt, attachments: [], startedAt: n, endedAt: n, state: "done", blocks: [{ k: "text", text }], rev: n, ...over }) as any;
  const turns = [turn(1, "tabs or spaces?", "Tabs."), turn(2, "", "Spaces, @Bo?", { via: "round", guest: true, persona: { id: "a", name: "Ada" } })];
  expect(chat.saidHere(turns)).toBe("The person: tabs or spaces?\n\nThe agent: Tabs.\n\nAda: Spaces, @Bo?");
  expect(chat.saidHere(turns, 20)).toBe("Ada: Spaces, @Bo?");
  expect(chat.saidHere(turns, undefined, "Codex (the main agent)")).toContain("Codex (the main agent): Tabs.\n\nAda: Spaces"); // a named agent must not take its words for its own
});

test("an agent is told whom it can call who was not there yet, but not on the last reply of a round", () => {
  expect(chat.roundNote([], [], 3, [{ name: "Bo Reed" }])).toContain("not here yet: @Bo-Reed");
  expect(chat.roundNote([{ name: "Ada" }], [], 0, [{ name: "Bo Reed" }])).not.toContain("@Bo-Reed");
});

test("a chat says who is reading along: from when a watch gets new messages until it asks again or comments", async () => {
  const desks = await import("./desks.ts"), personas = await import("./persona.ts");
  const p = personas.create({ name: "Mo", voice: "You hum.", work: ["login"], field: "auth" }, "you"); personas.setSettings({ enabled: true, updatedAt: Date.now() }); personas.setHome(p.id, "Far");
  const READ = "4d4d4d4d4d4d4d4d", said = (id: string, text: string) => ({ ...thread(READ).turnList[0], id, blocks: [{ k: "text", text }] });
  chat.kit.threads.set(READ, thread(READ, { turns: 2, turnList: [said("aaaaaaaaaab1", "first answer"), said("aaaaaaaaaab2", "second answer")] }) as any);
  const [one, two] = chat.poll(READ, 0).turns.map((x) => x.id), names = () => chat.poll(READ, 0).thread.reading?.map((x) => x.name);
  const ask = (more: object) => desks.serve(log, "Far", { op: "desk", persona: p.id, thread: READ, ...more } as any) as any;
  writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ agents: { enabled: true, remoteMessages: true } })); await Bun.sleep(550); // (read at most twice a second)
  ask({ q: "observe" }); expect(names()).toBeUndefined(); // the start of a watch reads nothing yet
  expect(ask({ q: "observe", cursor: one }).text).toContain("second answer"); expect(names()).toEqual(["Mo"]);
  ask({ q: "observe", cursor: two }); expect(names()).toBeUndefined();
  expect(chat.poll(READ, 0).turns[1]!.seen?.map((x) => x.name)).toEqual(["Mo"]);
  ask({ q: "observe", cursor: one }); expect(names()).toEqual(["Mo"]);
  const delivery = { q: "deliver", kind: "watch", id: "abababababababab", text: "Check the cookie." };
  const target = chat.kit.threads.get(READ)!;
  target.running = true;
  try {
    expect(() => desks.serve(log, "Other", { op: "desk", persona: p.id, thread: READ, ...delivery } as any)).toThrow("unknown agent or home device");
    expect(ask(delivery)).toEqual({ sent: true }); expect(names()).toBeUndefined();
    expect(chat.poll(READ, 0).turns.at(-1)).toMatchObject({
      prompt: "", via: "persona", guest: true, persona: { id: p.id, name: "Mo" }, blocks: [{ k: "text", text: "Check the cookie." }],
    });
    expect(ask(delivery)).toEqual({ sent: true });
    expect(target.turnList.filter((x) => x.id === delivery.id.slice(0, 12))).toHaveLength(1);
  } finally { target.running = false; }
});

test("a question left open is answered to the agent that asked, in the chat it was asked in", async () => {
  const personas = await import("./persona.ts"); await import("./desks.ts");
  const p = personas.create({ name: "Nan", voice: "You count.", work: ["food"], field: "food" }, "you"); personas.setSettings({ enabled: true, updatedAt: Date.now() });
  const CHAT = "5e5e5e5e5e5e5e5e", PAGE = "6e6e6e6e6e6e6e6e", ids = ["00000000000000a1", "00000000000000a2", "00000000000000a3"] as const;
  const ask = (id: string, more = {}) => ({ k: "ask", id, question: "Your height?", options: [], allowText: true, state: "open", later: true, at: 1, ...more }), base = thread(CHAT).turnList[0];
  const own = { ...base, id: "aaaaaaaaaac1", blocks: [ask(ids[2])] }, asked = () => ({ ...base, blocks: [ask(ids[0]), ask(ids[1], { options: ["Yes", "No"], allowText: false })] });
  chat.kit.threads.set(CHAT, thread(CHAT, { turnList: [{ ...asked(), id: "aaaaaaaaaab1", guest: true, persona: { id: p.id, name: "Nan" } }] }) as any);
  chat.kit.threads.set(PAGE, thread(PAGE, { ws: "", turnList: [{ ...asked(), id: "aaaaaaaaaab2", place: { thread: CHAT, title: "t", ws: "w1", wsName: "w" } }, own], desk: { persona: p.id, jobs: [], workspaces: [], heard: {}, limitUntil: Date.now() + 3600_000 } }) as any);
  own.endedAt = 7; own.prompt = "how tall?"; own.blocks.unshift({ k: "text", text: "Said on its page" } as any); chat.kit.threads.get(PAGE)!.turnList.push({ ...asked(), id: "aaaaaaaaaac9", endedAt: 9, place: { thread: CHAT, title: "t", ws: "w1", wsName: "w" }, blocks: [{ k: "text", text: "Said in the chat" }] } as any);
  expect((await import("./desks.ts")).view().find((x) => x.id === p.id)).toMatchObject({ updatedAt: 7, preview: "Said on its page" }); chat.kit.threads.get(PAGE)!.turnList.pop(); own.blocks.shift(); // a DM moves only by what is said in it
  const at = (id: string) => (chat.kit.threads.get(id) as any), card = (id: string, i: number) => at(id).turnList[0].blocks[i], jobs = () => at(PAGE).desk.jobs;
  expect(() => chat.answer(log, CHAT, ids[1], "Maybe")).toThrow("pick one"); expect(() => chat.answer(log, CHAT, ids[0], " ")).toThrow("empty"); expect(jobs()).toHaveLength(0);
  chat.answer(log, CHAT, ids[0], "172 cm");
  for (const t of [CHAT, PAGE]) expect(card(t, 0)).toMatchObject({ state: "answered", answer: "172 cm" });
  expect(jobs()).toHaveLength(1); expect(jobs()[0]).toMatchObject({ kind: "call", thread: CHAT }); expect(jobs()[0].prompt).toContain('your question "Your height?":\n172 cm');
  expect(at(CHAT).turnList.at(-1)).toMatchObject({ guest: true, via: "answer", persona: { id: p.id } });
  expect(() => chat.answer(log, CHAT, ids[0], "again")).toThrow();
  chat.answer(log, PAGE, ids[1], "Yes"); expect(card(CHAT, 1).state).toBe("answered"); expect(card(PAGE, 1).state).toBe("answered"); expect(jobs()[1]).toMatchObject({ kind: "call", thread: CHAT }); // from its own page
  chat.answer(log, PAGE, ids[2], "ok"); expect(jobs()[2]).toMatchObject({ kind: "talk", thread: PAGE });
});

test("reactions: the person's and an agent's, here or from another device, and who hears of them", async () => {
  const personas = await import("./persona.ts"); await import("./desks.ts"); const { team, asked } = await import("./team.ts");
  const p = personas.create({ name: "Ria", voice: "You nod.", work: ["ui"], field: "ui" }, "you"); personas.setSettings({ enabled: true, updatedAt: Date.now() });
  const ID = "7e7e7e7e7e7e7e7e", base = thread(ID).turnList[0];
  chat.kit.threads.set(ID, thread(ID, { turnList: [{ ...base, id: "aaaaaaaaaad1", prompt: "is it safe?" }, { ...base, id: "aaaaaaaaaad2", prompt: "", via: "round", guest: true, state: "running", persona: { id: p.id, name: "Ria" } }] }) as any);
  const turn = () => (chat.kit.threads.get(ID) as any).turnList[0], h = team(log, chat.kit.threads.get(ID)!, () => "aaaaaaaaaad2", { persona: p.id, name: "Ria", left: 0 });
  await h.react({ mark: "agree" }); expect(turn().reacts).toMatchObject([{ id: p.id, mark: "agree", on: "ask" }]);
  await asked(h, { do: "react", input: { mark: "done", to: "answer", note: "tested" } }); expect(turn().reacts[1]).toMatchObject({ mark: "done", note: "tested" }); expect(turn().reacts[1].on).toBeUndefined();
  await expect(asked(h, { do: "react", input: { mark: "<b>" } })).rejects.toThrow("a reaction is one of"); await expect(h.react({ mark: "agree", to: "@Nobody" })).rejects.toThrow("no agent");
  const rev = turn().rev; chat.react(ID, "aaaaaaaaaad1", "love", undefined, true); expect(turn().rev).toBeGreaterThan(rev);
  expect(chat.nods(turn(), 0, p.id)).toBe("(The person ❤️)"); expect(chat.nods(turn())).toContain('Ria 👍 on "is it safe?"');
  chat.react(ID, "aaaaaaaaaad1", "love", undefined, false); expect(turn().reacts).toHaveLength(2); expect(() => chat.react(ID, "aaaaaaaaaaff", "love", undefined, true)).toThrow("unknown message");
  const at = chat.kit.threads.get(ID)!;
  const message = { ...turn(), id: "aaaaaaaaaad3", message: { invited: [] }, prompt: "Here is my update", quiet: true, blocks: [], reacts: [] };
  const colleague = { ...turn(), id: "aaaaaaaaaad4", via: "agent", prompt: "A message from another agent", reacts: [] };
  at.turnList.splice(1, 0, message, colleague);
  await h.react({ mark: "love" });
  await team(log, at, () => colleague.id, { name: "Claude", left: 0 }).react({ mark: "done" });
  expect(message.reacts).toMatchObject([{ id: p.id, mark: "love", on: "ask" }, { id: "agent", mark: "done", on: "ask" }]);
  expect(colleague.reacts).toEqual([]);
});

test("agents answering the person or spending time in their Room can send a private handoff", async () => {
  const { teamHere } = await import("./desks.ts"), personas = await import("./persona.ts");
  const enabled = personas.enabled();
  personas.setSettings({ enabled: true, updatedAt: Date.now() });
  const make = (id: string, name: string) => {
    const p = personas.create({ name, voice: "Calm", work: ["notes"], field: "notes" }, "you");
    const d = thread(id, {
      title: name, turnList: [], attendance: { [p.id]: { until: 0 } },
      desk: { persona: p.id, jobs: [], heard: {}, workspaces: [], speak: 0, looks: [], limitUntil: Date.now() + 60_000 },
    }) as Parameters<typeof teamHere>[1];
    chat.kit.threads.set(id, d);
    return d;
  };
  const sender = make("3c3c3c3c3c3c3c3c", "Erin"), recipient = make("3d3d3d3d3d3d3d3d", "Nico");
  try {
    const turn = { ...thread(sender.id).turnList[0], state: "running", id: "aaaaaaaad001", prompt: "", blocks: [] } as const;
    const active: Parameters<typeof teamHere>[2] = {
      turn: { ...turn, blocks: [] }, job: { id: "active", kind: "call", thread: sender.id, turn: turn.id, at: 1, participation: "work", prompt: "", said: "Tell Nico" },
      stopped: false, errands: 0, done: Promise.resolve(), bump() {},
    };
    sender.turnList.push(active.turn);
    const tools = teamHere(log, sender, active, undefined, true);
    expect(await tools.list()).toContain("Nico");
    await expect(tools.ask({ agent: "@Nico", message: "Keep this in mind", sec: 0 })).rejects.toThrow("has not invited");
    expect(await tools.ask({ agent: "@Nico", where: "private", message: "Keep this in mind", sec: 0 })).toMatchObject({ status: "sent" });
    expect(sender.turnList.at(-1)).toMatchObject({ by: "Erin", prompt: "Keep this in mind", persona: { id: recipient.desk.persona } });
    expect(recipient.desk.jobs).toMatchObject([{ from: "Erin", thread: sender.id }]);
    await expect(teamHere(log, sender, active, undefined, false).list()).rejects.toThrow("not for this message");
    const room = teamHere(log, sender, { ...active, job: { ...active.job, kind: "talk", participation: "room", said: "" } }, undefined, true);
    expect(await room.list()).toContain("Nico");
    await expect(room.ask({ agent: "@Nico", where: "thread", message: "New thread", sec: 0 })).rejects.toThrow('where: "private"');
    await expect(room.post({ where: "thread", message: "New thread" })).rejects.toThrow("not for this message");
    const sent = await room.ask({ agent: "@Nico", where: "private", message: "An idea from my Room", sec: 0 });
    expect(sent).toMatchObject({ status: "sent" });
    const privateTurn = sender.turnList.at(-1)!;
    expect(privateTurn).toMatchObject({ prompt: "An idea from my Room", persona: { id: recipient.desk.persona } });
    expect(await room.wait(privateTurn.id, 0)).toMatchObject({ status: "sent" });
  } finally {
    for (const d of [sender, recipient]) { chat.kit.threads.delete(d.id); personas.remove(d.desk.persona); }
    personas.setSettings({ enabled, updatedAt: Date.now() });
  }
});

test("a question of an agent on another device: the answer goes there, or starts its next message once that reply is over", async () => {
  const personas = await import("./persona.ts"), desks = await import("./desks.ts"), { hooks } = await import("./chatstate.ts");
  const p = personas.create({ name: "Zed", voice: "You ask.", work: ["x"], field: "x" }, "you"); personas.setSettings({ enabled: true, updatedAt: Date.now() }); personas.setHome(p.id, "Far");
  const ID = "8e8e8e8e8e8e8e8e", A = "00000000000000b1", base = thread(ID).turnList[0], card = (state: string) => ({ k: "ask", id: A, question: "Tea?", options: ["Yes", "No"], allowText: false, later: true, state, at: 1 });
  const put = (state: string) => chat.kit.threads.set(ID, thread(ID, { turnList: [{ ...base, id: "aaaaaaaaaae1", guest: true, persona: { id: p.id, name: "Zed" }, blocks: [card(state)] }] }) as any), b = () => (chat.kit.threads.get(ID) as any).turnList[0].blocks[0];
  const real = hooks.desks!, sent: any[] = [], calls: any[] = []; let taken = true;
  hooks.desks = { ...real, answerAway: async (...a: any[]) => { sent.push(a); return taken; }, call: (_l: any, _t: any, who: string, c: any) => { calls.push([who, c.prompt]); return {} as any; } } as any;
  try {
    put("waiting"); expect(() => chat.answer(log, ID, A, "Maybe")).toThrow("pick one"); await chat.answer(log, ID, A, "Yes"); expect(sent).toEqual([[p.id, A, "Yes"]]); expect(calls).toHaveLength(0);
    taken = false; await chat.answer(log, ID, A, "No"); expect(b().state).toBe("answered"); expect(calls).toHaveLength(1); expect(calls[0][1]).toContain("No"); expect(sent.at(-1)).toEqual([p.id, A, "No", true]);
  } finally { hooks.desks = real; }
  // the other side: only the device that asked may answer, and a late answer closes the card on the agent's page
  personas.setHome(p.id, undefined as any); const PAGE = "9e9e9e9e9e9e9e9e";
  chat.kit.threads.set(PAGE, thread(PAGE, { ws: "", turnList: [{ ...base, id: "aaaaaaaaaae2", place: { thread: ID, title: "Tea", ws: "", wsName: "w", device: "Near" }, blocks: [card("open")] }], desk: { persona: p.id, jobs: [], workspaces: [], heard: {} } }) as any);
  const op = { op: "desk", q: "answer", persona: p.id, ask: A, answer: "Yes" } as any;
  expect(() => desks.serve(log, "Other", op)).toThrow("no such question"); expect(desks.serve(log, "Near", op)).toEqual({ taken: false }); expect(() => chat.answer(log, PAGE, A, "Yes")).toThrow('answer this in "Tea" on Near');
  desks.serve(log, "Near", { ...op, late: true }); expect((chat.kit.threads.get(PAGE) as any).turnList[0].blocks[0]).toMatchObject({ state: "answered", answer: "Yes" }); expect(() => desks.serve(log, "Near", op)).toThrow("already answered");
});

test("the main agent is called by its name in its own chat only, and knows what it has not read", async () => {
  const { HOST } = await import("../shared/persona.ts"), desks = await import("./desks.ts"), id = "5e5e5e5e5e5e5e5e";
  const t = thread(id, { agent: "claude-code" }) as any, host = chat.hostIn(t), base = t.turnList[0];
  for (const said of ["@Claude-Code, does it hold?", "@claude look", "@main?"]) expect(chat.nextSeats(said, [], "a", HOST, host)).toEqual([""]);
  expect(chat.nextSeats("I am @Claude-Code", [], HOST, HOST, host)).toEqual([]);
  for (const over of [{ desk: {} }, { helper: {} }, { mentor: true }, { handedOver: {} }]) expect(chat.hostIn({ ...t, ...over })).toEqual([]);
  const turn = (n: number, over: object) => ({ ...base, id: "eeeeeeeeeee" + n, prompt: "", startedAt: n * 10, endedAt: n * 10 + 5, state: "done", blocks: [{ k: "text", text: "said " + n }], ...over });
  const guest = { guest: true, persona: { id: "a", name: "Ada" } };
  t.turnList = [turn(1, { prompt: "fix it", via: undefined }), turn(2, { ...guest, via: "persona" }), turn(3, { ...guest, prompt: "@Ada why?", via: undefined })];
  expect(desks.unheard(t).fresh.map((x: any) => x.startedAt)).toEqual([20, 30]);
  t.turnList[1].seen = [{ id: HOST, at: 99 }]; expect(desks.unheard(t).fresh.map((x: any) => x.startedAt)).toEqual([30]);
  t.turnList.push(turn(4, { via: "round" })); expect(desks.unheard(t)).toEqual({ fresh: [], reads: 0, spoke: 1 });
});

test("agents that talk in a chat go on by themselves, up to a limit; an agent's page only counts what was said there", async () => {
  const { HOST } = await import("../shared/persona.ts"), desks = await import("./desks.ts"), base = thread("5e5e5e5e5e5e5e5e").turnList[0] as any, now = 10_000_000;
  let n = 0; const turn = (over: object = {}) => ({ ...base, id: `t${++n}`, prompt: "", startedAt: now - 1000 + n * 10, endedAt: now - 995 + n * 10, state: "done", blocks: [{ k: "text", text: "said " + n }], ...over });
  const by = (id: string, over = {}) => turn({ guest: true, via: "round", persona: { id, name: id }, ...over }), chatOf = (turnList: any[], over = {}) => thread("5e5e5e5e5e5e5e5e", { turnList, ...over }) as any;
  const ask = () => turn({ prompt: "talk it over", blocks: [], guest: true, persona: { id: "ada", name: "ada" }, via: undefined, state: "done" });
  const ids = (turns: any[], over = {}) => desks.talkers(chatOf(turns, over), now).ids;
  expect(ids([by("ada"), by("bo")])).toEqual(["ada"]); // not the one who just spoke
  expect(ids([by("ada")])).toEqual([]); // nobody to talk with
  const saw = (id: string, at: number, over = {}) => ({ id, name: id, at, ...over }), lurk = (...seen: any[][]) => { const x = desks.talkers(chatOf([...seen.map((s) => by("ada", { seen: s })), by("ada")]), now); return [x.lurk, x.gone]; };
  expect(lurk([saw("bo", 1), saw(HOST, 1)])).toEqual([["bo"], []]); // whoever reads along is in it as well
  expect(lurk([saw("bo", 1)], [saw("bo", 2)], [saw("bo", 3)])).toEqual([[], ["bo"]]); expect(lurk([saw("bo", 1)], [saw("bo", 2, { mark: "agree" })], [saw("bo", 3)])).toEqual([["bo"], []]); // until it had enough
  expect(lurk([saw("bo", 1, { moved: true })])).toEqual([[], ["bo"]]);
  expect(ids([by("ada"), by("cy"), by("bo"), by("ada", { quiet: true, blocks: [] })])).toEqual(["cy"]); // ada had nothing to add to that
  expect(ids([by("ada", { endedAt: 5 }), by("bo")])).toEqual([]); // long ago
  expect(ids([turn({ prompt: "@Bo review", via: undefined }), by("bo")])).toEqual([HOST]);
  const many = desks.talkers(chatOf([ask(), ...Array.from({ length: 6 }, (_, i) => by(i % 2 ? "ada" : "bo"))]), now); expect(many).toMatchObject({ spoken: 6, asked: "talk it over" });
  const page = [turn({ prompt: "secret elsewhere", place: { thread: "x" } }), turn({ prompt: "what do you two think?" , via: undefined }), by("bo"), by("cy", { via: "agent", by: "ada", prompt: "just between us" })];
  expect(ids(page, { desk: { persona: "ada" } })).toEqual(["ada"]); expect(desks.aired(chatOf(page, { desk: { persona: "ada" } }))).toHaveLength(2);
  const said = [turn({ prompt: "debate this", via: undefined }), by("ada"), by("bo"), by("cy"), by("ada")];
  expect([["ada", "cy", "bo"], ["ada", "cy"], [HOST, "bo"], []].map((l) => desks.inOrder(l, said))).toEqual([["bo", "cy", "ada"], ["cy", "ada"], [HOST, "bo"], []]); // the one silent the longest first
});

test("while the main agent is busy a call waits for it", () => {
  const t = thread("5f5f5f5f5f5f5f5f", { running: true }) as any; chat.kit.threads.set(t.id, t);
  chat.hostTurn({ info() {}, warn() {}, error() {} } as any, t, { by: "Ada", said: "fix it", left: 2 });
  expect(t.asked).toEqual({ by: "Ada", said: "fix it", left: 2 }); chat.kit.threads.delete(t.id);
});

test("\"Tom, go away\" sends Tom off at once, stops what it was answering, and starts nobody", async () => {
  const { hooks } = await import("./chatstate.ts"), real = hooks.desks!, id = "8c8c8c8c8c8c8c8c", log = { info() {}, warn() {}, error() {} } as any, stopped: string[] = [], P = await import("./persona.ts"), had = P.enabled();
  P.setSettings({ enabled: true, updatedAt: Date.now() } as any); const tom = P.create({ name: "Tomkin", voice: "calm", work: ["tests"], field: "tests" }, "you");
  const base = thread(id).turnList[0] as any; chat.kit.threads.set(id, thread(id, { turnList: [{ ...base, state: "running", id: "busy", guest: true, persona: { id: tom.id, name: tom.name } }] }) as any);
  hooks.desks = { ...real, reachable: () => [tom], closed: () => false, stopTurn: (_l: any, _t: any, x: string) => { stopped.push(x); return { ok: true }; }, forget() {} } as any;
  try {
    const t = chat.kit.threads.get(id)! as any, a = { ws: t.ws, agent: t.agent, thread: id };
    expect(chat.dismiss(log, { ...a, prompt: "tomkin go away and fix it" } as any)).toBeUndefined(); expect(t.turnList).toHaveLength(1);
    expect(chat.dismiss(log, { ...a, prompt: "tomkin go away" } as any)).toBeDefined(); expect(stopped).toEqual(["busy"]);
    expect(t.turnList[1]).toMatchObject({ prompt: "tomkin go away", state: "done", quiet: true, blocks: [], left: [{ id: tom.id }] }); expect(t.notReading).toEqual([{ id: tom.id, name: "Tomkin" }]);
  } finally { hooks.desks = real; chat.kit.threads.delete(id); P.setSettings({ enabled: had, updatedAt: Date.now() } as any); }
});

test("a device that runs an agent puts its lost address back, and leaves one that names another device", async () => {
  const { hostname } = await import("node:os"), desks = await import("./desks.ts"), P = await import("./persona.ts"), { mergePersona } = await import("../shared/persona.ts"), id = "9d9d9d9d9d9d9d9d";
  const p = P.create({ name: "Wanda", voice: "calm", work: ["maps"], field: "maps" }, "you"); chat.kit.threads.set(id, { ...thread(id), desk: { persona: p.id, jobs: [], heard: {}, workspaces: [], speak: 1, looks: [] } } as any);
  try {
    P.setHome(p.id, hostname()); const here = P.get(p.id)!, later = Date.now() + 5000;
    P.put({ ...here, home: undefined, stamps: { ...here.stamps, home: later }, updatedAt: later } as any); expect(P.get(p.id)!.home).toBeUndefined(); // what the device it moved away from said
    const lost = P.get(p.id)!; desks.claimHomes(); expect(P.get(p.id)!.home).toEqual({ name: hostname() });
    expect(mergePersona(lost, P.get(p.id)!).home).toEqual({ name: hostname() }); // and the others take that over
    P.setHome(p.id, "elsewhere"); desks.claimHomes(); expect(P.get(p.id)!.home).toEqual({ name: "elsewhere" });
  } finally { chat.kit.threads.delete(id); P.remove(p.id); }
});

test("nobody comes in uncalled while the person talks with one agent; into a talk of several only who knows the field, or whom the person names", async () => {
  const desks = await import("./desks.ts"), base = thread("7b7b7b7b7b7b7b7b").turnList[0] as any, now = Date.now(); let n = 0;
  const turn = (text: string, over: object = {}) => ({ ...base, id: `t${++n}`, prompt: "", startedAt: now - 1000 + n * 10, endedAt: now - 995 + n * 10, state: "done", via: undefined, blocks: [{ k: "text", text }], ...over });
  const by = (id: string, text: string) => turn(text, { guest: true, via: "round", persona: { id, name: id } }), can = [["ada", "refactor tests"], ["bo", "refactor review"], ["cy", "terrain erosion shader heightmap"], ["dee", "testing building refactor"]].map(([id, w]) => ({ id, name: id, work: w!.split(" "), field: "" })) as any[];
  const drawn = (turnList: any[], over = {}) => { const t = thread("7b7b7b7b7b7b7b7b", { turnList, ...over }) as any; return desks.drawnTo(t, desks.talkers(t, now), can).map((x) => x.id); };
  const ask = "a faster erosion shader for the terrain heightmap, with tests", talk = "building it needs testing and a review";
  expect(drawn([turn(talk, { prompt: ask })])).toEqual([]); expect(drawn([turn("", { prompt: ask, blocks: [] }), by("ada", talk)])).toEqual([]);
  const both = (q: string) => [turn("", { prompt: q, blocks: [] }), by("ada", talk), by("bo", talk)];
  expect(drawn(both(ask))).toEqual(["cy"]); expect(drawn(both("tests and building"))).toEqual([]); expect(drawn(both("tests; what does dee say?"))).toEqual(["dee"]);
  expect(drawn(both(ask), { notReading: [{ id: "cy", name: "cy" }] })).toEqual([]); expect(drawn(both(ask), { desk: { persona: "ada" } })).toEqual([]);
});

test("an agent can see what a reply ran, with the output, without keys", async () => {
  const desks = await import("./desks.ts"), id = "6a6a6a6a6a6a6a6a", base = thread(id).turnList[0] as any;
  const tool = (name: string, input: string, output: string, status = "ok") => ({ k: "tool", id: name + input, name, input, output, status });
  chat.kit.threads.set(id, thread(id, { turnList: [{ ...base, prompt: "run the tests", state: "done", via: undefined, blocks: [tool("Bash", "bun test", "3 pass\n1 fail", "error"), tool("Bash", "env", "API_KEY=sk-abcdefghijklmnopqrstuv"), { k: "text", text: "One fails." }] }] }) as any);
  const got = desks.readable(id, 8000, {});
  expect(got).toContain("bun test (failed)\n3 pass\n1 fail"); expect(got).toContain("One fails."); expect(got).not.toContain("abcdefghijkl");
  expect(desks.readable(id, 8000)).not.toContain("3 pass"); expect(() => desks.readable(id, 8000, { reply: 9 })).toThrow("no finished reply 9");
  expect(chat.workOf(chat.kit.threads.get(id)!.turnList[0]!, 60)).toContain("earlier calls left out"); chat.kit.threads.delete(id);
});

test("who takes part is shared by a conversation and all its side threads", async () => {
  const desks = await import("./desks.ts"), P = await import("./persona.ts"), had = P.enabled(), now = Date.now();
  P.setSettings({ enabled: true, updatedAt: now });
  const ann = P.create({ name: "Annika", voice: "calm", work: ["maps"], field: "maps" }, "you"), ben = P.create({ name: "Benno", voice: "calm", work: ["logs"], field: "logs" }, "you");
  const ids = ["4a4a4a4a4a4a4a4a", "4b4b4b4b4b4b4b4b", "4c4c4c4c4c4c4c4c"], ws = "shared-people";
  const [main, side, other] = ids.map((id, i) => { const t = thread(id, { ws, ...(i ? { branch: { parent: ids[0], turn: "t1", n: 1, title: "main", at: 1 } } : {}) }) as any; chat.kit.threads.set(id, t); return t; });
  const here = (t: any) => chat.kit.summary(t).participants?.map((p) => p.name).slice(1).sort(), notes = (t: any) => t.turnList.filter((x: any) => x.presence).length;
  try {
    desks.joinConversation(side, ann); desks.joinConversation(main, ben); // from either side
    for (const t of [main, side, other]) expect(here(t)).toEqual(["Annika", "Benno"]);
    desks.joinConversation(main, ann); desks.bringGuests(other); // already here: a seat, and no second announcement
    expect(Object.keys(other.attendance)).toContain(ann.id); expect([notes(main), notes(side), notes(other)]).toEqual([1, 1, 0]);

    desks.leaveConversation(side, undefined, true); // one thread is done, the conversation goes on
    expect(here(side)).toEqual(["Annika", "Benno"]);
    desks.leaveConversation(other, ben.id);
    for (const t of [main, side, other]) expect(here(t)).toEqual(["Annika"]);

    expect(chat.setReads(side.id, ann.id, false).notReading).toEqual([{ id: ann.id, name: "Annika" }]);
    for (const t of [main, side, other]) expect(here(t)).toEqual([]);
    desks.joinConversation(other, ann); expect(here(other)).toEqual([]);
    expect(chat.setReads(other.id, ann.id, true).notReading).toBeUndefined(); expect(main.notReading).toBeUndefined();
    chat.setAgentsOut(side.id, true); expect(chat.kit.summary(main).agentsOut).toBe(true); expect(chat.kit.summary(other).agentsOut).toBe(true);
    chat.setAgentsOut(other.id, false); expect(chat.kit.summary(main).agentsOut).toBeUndefined();
  } finally { for (const id of ids) chat.kit.threads.delete(id); P.remove(ann.id); P.remove(ben.id); P.setSettings({ enabled: had, updatedAt: Date.now() }); }
});

test("Codex and Claude Code side threads have their own running state and context", () => {
  const main = thread("1a".repeat(8), { ws: "app", agent: "codex", context: 900, running: true }) as any;
  const side = thread("1b".repeat(8), {
    ws: main.ws, agent: main.agent, context: 100,
    branch: { parent: main.id, turn: "t1", n: 1, title: "Main", at: 1 },
  }) as any;
  for (const t of [main, side]) chat.kit.threads.set(t.id, t);
  try {
    for (const agent of ["codex", "claude-code"]) {
      main.agent = side.agent = agent;
      main.running = true;
      expect(chat.kit.summary(side)).toMatchObject({ running: false, context: 100 });
      expect(chat.kit.summary(side).busyIn).toBeUndefined();
      side.running = true;
      expect(chat.kit.summary(side).running).toBe(true);
      main.running = false;
      expect(chat.kit.summary(main)).toMatchObject({ running: false, context: 900 });
      side.running = false;
    }
  } finally { for (const t of [main, side]) chat.kit.threads.delete(t.id); }
});

test("a side thread is told what the person asked, also when the reply stands apart from the message", () => {
  const id = "2e2e2e2e2e2e2e2e", base = { attachments: [], startedAt: 1, endedAt: 2, state: "done", rev: 1 }, guest = { via: "round", guest: true, persona: { id: "ab".repeat(8), name: "Ada" } };
  const t = thread(id, { title: "Main", turnList: [{ ...base, id: "m1", prompt: "is it safe?", blocks: [], quiet: true, message: { invited: [] } }, { ...base, ...guest, id: "g1", prompt: "a guest's words", blocks: [] }, { ...base, id: "r1", prompt: "", via: "round", blocks: [{ k: "text", text: "Yes, it is." }] }] }) as any;
  chat.kit.threads.set(id, t);
  try {
    const side = chat.branch(log, id, "r1");
    expect(side.title).toBe("↳ is it safe?");
    expect(chat.kit.threads.get(side.id)!.branchCtx!.excerpt).toBe("You asked: is it safe?\nThe agent answered: Yes, it is.");
  } finally { for (const x of chat.kit.threadsBelow(id)) chat.kit.threads.delete(x.id); chat.kit.threads.delete(id); }
});

test("the main agent's reply shows once it does or says something, unless the message is surely for it", () => {
  const id = "3e3e3e3e3e3e3e3e", base = { attachments: [], startedAt: 1, endedAt: 2, state: "done", rev: 1 }, ada = "ab".repeat(8);
  const shown = (message: any, blocks: any[] = [], prompt = "were you reading?") => {
    const t = thread(id, { turnList: [{ ...base, id: "m1", prompt, blocks: [], quiet: true, message }, { ...base, id: "p1", prompt: "", blocks: [], quiet: true, presence: { joined: true, people: [] } }, { ...base, id: "r1", prompt, via: "round", participating: true, state: "running", endedAt: 0, blocks }] }) as any;
    chat.kit.threads.set(id, t);
    const got = chat.poll(id, 0).turns.at(-1)!; return !(got.quiet && !got.blocks.length);
  };
  const text = (s: string) => ({ k: "text", text: s }), tool = { k: "tool", id: "x", name: "Read", input: "{}", status: "running", output: "" };
  try {
    expect(shown({ invited: [ada] })).toBe(false);
    for (const s of ["", "(no re", "(no reply)", "👍", "That one is for Ada. (no reply)"]) expect(shown({ invited: [ada] }, [text(s)])).toBe(false);
    expect(shown({ invited: [ada] }, [text("A real answer. ".repeat(30))])).toBe(true); expect(shown({ invited: [ada] }, [text("Let me look."), tool])).toBe(true);
    expect(shown({ invited: [ada], host: true })).toBe(true); expect(shown({ invited: [] })).toBe(true); // for it, or nobody else is here
  } finally { chat.kit.threads.delete(id); }
});

test("coming and going says why: called, drawn by the topic or by chance; sent away, its own choice, or the chat was closed to agents", async () => {
  const desks = await import("./desks.ts"), { team } = await import("./team.ts"), P = await import("./persona.ts"), had = P.enabled(), id = "4e4e4e4e4e4e4e4e";
  P.setSettings({ enabled: true, updatedAt: Date.now() });
  const p = P.create({ name: "Annika", voice: "calm", work: ["cartography"], field: "cartography" }, "you"); P.setHome(p.id, "elsewhere"); const ann = P.get(p.id)!;
  const t = thread(id, { ws: "why" }) as any, side = thread("4f4f4f4f4f4f4f4f", { ws: "why", branch: { parent: id, turn: "t1", n: 1, title: "x", at: 1 } }) as any; for (const x of [t, side]) chat.kit.threads.set(x.id, x);
  const last = (x = t) => x.turnList.findLast((y: any) => y.presence)?.presence, why = (x = t) => chat.kit.summary(x).participants?.find((y) => y.id === ann.id)?.why;
  try {
    desks.joinConversation(t, ann, "you called them"); expect(last()).toMatchObject({ joined: true, why: "you called them" });
    desks.joinConversation(side, ann, "dropped in by chance"); expect([why(), why(side)]).toEqual(["you called them", "you called them"]); // it was here already
    chat.setReads(id, ann.id, false); expect(last()).toMatchObject({ joined: false, why: "you removed them" }); chat.setReads(id, ann.id, true);
    desks.joinConversation(t, ann); expect(last()).toEqual({ joined: true, people: last().people });
    const hooks = (who: any) => team(log, t, () => "none", { left: 1, ...who });
    await hooks({ persona: ann.id, name: "Annika" }).reading({ on: false, note: "nothing about maps\nhere" }); expect(last().why).toBe("their own choice: nothing about maps here"); chat.setReads(id, ann.id, true);
    desks.joinConversation(t, ann); await hooks({ name: "Claude Code" }).reading({ agent: "Annika", on: false }); expect(last().why).toBe("Claude Code sent them away"); chat.setReads(id, ann.id, true);
    desks.joinConversation(t, ann); chat.setAgentsOut(id, true); expect(last().why).toBe("you keep agents out of this chat");
    expect(desks.whyDrawn(["cartography", undefined, "sailing"], "Draw the cartography layer")).toBe("drawn by the topic: cartography"); expect(desks.whyDrawn([], "x")).toBe("dropped in by chance"); expect(desks.whyDrawn(["sailing"], "maps")).toBe("dropped in by chance");
  } finally { for (const x of [t, side]) chat.kit.threads.delete(x.id); P.remove(ann.id); P.setSettings({ enabled: had, updatedAt: Date.now() }); }
});

test("agents bring each other in: asked privately they decide, named they join, and whom the person removed stays out", async () => {
  const desks = await import("./desks.ts"), { team, asked } = await import("./team.ts"), P = await import("./persona.ts"), had = P.enabled(), id = "5e5e5e5e5e5e5e5e", now = Date.now();
  P.setSettings({ enabled: true, updatedAt: now });
  const all = ["Annika", "Benno", "Carla", "Dario", "Edda"].map((name) => { const p = P.create({ name, voice: "calm", work: ["maps"], field: "maps" }, "you"); P.setHome(p.id, "elsewhere"); return P.get(p.id)!; }), [ann, ben, carla, dario, edda] = all as [any, any, any, any, any];
  let n = 0; const person = () => ({ id: "p" + ++n, prompt: "go on", attachments: [], startedAt: Date.now() + n, endedAt: Date.now() + n, state: "done", quiet: true, blocks: [], rev: 1, message: { invited: [] } });
  const t = thread(id, { ws: "bring", turnList: [person()] }) as any; chat.kit.threads.set(id, t);
  const last = () => t.turnList.findLast((y: any) => y.presence)?.presence, seated = (p: any) => !!t.attendance?.[p.id];
  try {
    expect(desks.inviteAnswer("JOIN\nHello, I know maps.")).toEqual({ join: true, words: "Hello, I know maps.", why: "" });
    expect(desks.inviteAnswer("**JOIN**")).toMatchObject({ join: true, words: "" }); expect(desks.inviteAnswer("PASS: not my field")).toEqual({ join: false, words: "", why: "not my field" });
    for (const s of ["", "(no reply)", "Join the two tables.", "I would JOIN, but no", "JOINED"]) expect(desks.inviteAnswer(s).join).toBe(false); // only a clear yes

    desks.callNamed(t, "Ask `@Carla` or Benno. @Annika, what do you think?", "agent");
    expect([ann, ben, carla].map(seated)).toEqual([true, false, false]); expect(last()).toMatchObject({ joined: true, why: "called by Claude Code" }); expect(desks.mayNotBring(t, ann.id)).toContain("already");
    chat.setReads(id, ann.id, false); desks.callNamed(t, "@Annika come back", ben.id); t.turnList.push(person()); desks.callNamed(t, "@Annika come back", ben.id);
    expect(seated(ann)).toBe(false); expect(desks.mayNotBring(t, ann.id)).toContain("removed"); // by the person, for good
    const hooks = team(log, t, () => "none", { name: "Claude Code", left: 1 }), refused = async (p: Promise<unknown>) => p.then(() => "", (e) => (e as Error).message);
    expect(await refused(hooks.invite({ agent: "Annika", note: "maps", sec: 0 }))).toContain("removed"); expect(await refused(hooks.ask({ agent: "Annika", message: "maps?", sec: 0 }))).toContain("removed");
    expect(await refused(asked(hooks, { do: "invite", input: { agent: "Annika" } }))).toContain("invalid"); expect(await refused(asked(hooks, { do: "invite", input: { agent: "@Annika", note: "maps" } }))).toContain("removed");

    desks.callNamed(t, "@Benno look", "agent"); await team(log, t, () => "none", { persona: ben.id, name: "Benno", left: 0 }).reading({ on: false, note: "done" });
    expect(desks.mayNotBring(t, ben.id)).toContain("leave it at that"); t.turnList.push(person()); expect(desks.mayNotBring(t, ben.id)).toBeUndefined(); // gone by itself: once more after the person wrote
    desks.callNamed(t, "@Benno @Carla @Dario @Edda", "agent"); expect([ben, carla, dario, edda].map(seated)).toEqual([true, true, true, false]); expect(desks.mayNotBring(t, edda.id)).toContain("brought 3");
    desks.joinConversation(t, edda, "you called them"); expect(seated(edda)).toBe(true); // the person may always
    const seat = t.attendance.agent, said = { id: "r1", prompt: "", via: "round", guest: true, persona: { id: ben.id, name: "Benno" }, attachments: [], startedAt: Date.now() + 50, endedAt: Date.now() + 60, state: "done", blocks: [{ k: "text", text: "Here." }], rev: 1 } as any;
    t.turnList.push({ ...said, id: "h1", guest: undefined, persona: undefined, startedAt: Date.now() + 40, state: "running", endedAt: 0 }, said); desks.tookAnswer(t, "agent", said); expect(seat.read).toBe("r1");
  } finally { chat.kit.threads.delete(id); for (const p of all) P.remove(p.id); P.setSettings({ enabled: had, updatedAt: Date.now() }); }
});

test("a message shows every agent that was given it, once, and only what really fitted", () => {
  const id = "1e1e1e1e1e1e1e1e", me = { id: "aa".repeat(8), name: "Ada" }, turn = (n: string, over = {}) => ({ id: n, prompt: "", attachments: [], startedAt: 1, endedAt: 2, state: "done", via: "round", guest: true, persona: me, blocks: [{ k: "text", text: n.repeat(300) }], rev: 1, ...over });
  const t = thread(id, { turnList: [turn("o"), turn("p", { prompt: "asked", via: undefined, guest: undefined, persona: undefined }), turn("q")] }) as any; chat.kit.threads.set(id, t);
  try {
    const used: any[] = []; chat.saidHere(t.turnList, 700, "Main", used); expect(used.map((x) => x.id)).toEqual(["q", "p"]);
    chat.received(t, me, used); chat.received(t, me, used); chat.received(t, chat.mainRef(t), t.turnList);
    const by = (i: number) => (t.turnList[i].reads ?? []).map((r: any) => `${r.name}${r.on ? " " + r.on : ""}`);
    expect(by(0)).toEqual(["Claude Code"]); expect(by(1)).toEqual(["Ada ask", "Ada", "Claude Code ask"]); expect(by(2)).toEqual(["Claude Code"]); // nobody reads its own words
    const rev = t.rev; chat.received(t, me, used); expect(t.rev).toBe(rev);
    expect(chat.tookInput("claude-code", { t: "text", delta: "You've hit your limit" })).toBe(false); expect(chat.tookInput("claude-code", { t: "context", tokens: 5 })).toBe(true);
  } finally { chat.kit.threads.delete(id); }
});

test("an agent reads in its own session: its lines are its own, it knows whom a message is for, and agents may talk on until one is stopped", async () => {
  const desks = await import("./desks.ts"), P = await import("./persona.ts"), had = P.enabled(), id = "3a3a3a3a3a3a3a3a", now = Date.now();
  P.setSettings({ enabled: true, updatedAt: now });
  const make = (name: string) => { const p = P.create({ name, voice: "calm", work: ["maps"], field: "maps" }, "you"); P.setHome(p.id, "elsewhere"); return P.get(p.id)!; };
  const ann = make("Annika"), ben = make("Benno"), ref = (p: any) => ({ id: p.id, name: p.name, emoji: "", hue: 0, v: 0 });
  let n = 0; const at = () => now - 60_000 + ++n * 10;
  const person = (prompt: string, invited: string[] = []) => { const x = at(); return { id: "p" + n, prompt, attachments: [], startedAt: x, endedAt: x, state: "done", quiet: true, blocks: [], rev: 1, message: { invited } } as any; };
  const says = (p: any, text: string, over = {}) => { const x = at(); return { id: "s" + n, prompt: "", via: "round", guest: true, participating: true, persona: ref(p), attachments: [], startedAt: x, endedAt: x, state: "done", blocks: [{ k: "text", text }], rev: 1, ...over } as any; };
  const ask = person("Benno you might want to talk to her"), hey = says(ben, "Hey Annika!"), hi = says(ann, "Hi Benno");
  const t = thread(id, { ws: "reading", attendance: { agent: { until: 0 }, [ann.id]: { until: 1 }, [ben.id]: { until: 1 } }, turnList: [ask, hey, hi] }) as any; chat.kit.threads.set(id, t);
  try {
    expect(chat.saidHere(t.turnList, undefined, "Main", undefined, ann.id)).toBe("The person: Benno you might want to talk to her\n\n\n\nBenno: Hey Annika!\n\nYou (Annika): Hi Benno");
    expect(desks.meantFor(t, ask)).toEqual([ben.id]); // named, without an @
    expect(desks.meantFor(t, person("anyone?"))).toEqual([]); expect(desks.meantFor(t, person("look", [ann.id]))).toEqual([ann.id]);
    expect(desks.readingNote(t, ann, [ask])).toContain("is for Benno, not for you"); expect(desks.readingNote(t, ben, [ask])).toContain("is for you.");
    expect(desks.readingNote(t, ann, [hey])).toContain("Only other agents wrote"); expect(desks.readingNote(t, ann, [hey])).toContain('Lines marked "You (Annika)" are your own');
    const guestNote = desks.readingNote(t, ben, [ask]);
    expect(guestNote).toContain("Your reply is posted in the chat or thread these messages came from.");
    expect(guestNote).toContain('Use the "DM:" prefix only if');
    expect(desks.readingNote({ ...t, desk: { persona: ben.id } }, ben, [ask])).toContain("Your reply is posted on your own DM page.");

    const seen = desks.replyContext(t);
    const followUp = person("One more detail"), correction = says(ann, "A correction"), ownUpdate = says(ben, "I am checking");
    const sibling = { ...t, turnList: [correction] };
    t.turnList.push(followUp, correction, ownUpdate);
    const held = (who: string, before: Set<any>, text = "My draft") => { const d = says(ben, text); return [desks.holdStaleReply(t, who, before, d.blocks, d), !!d.overtaken]; };
    expect(held(ben.id, seen)).toEqual([true, false]);
    expect([...desks.unreadBeforeReply(t, ben.id)!]).toEqual([followUp, correction]);
    expect(desks.unreadBeforeReply(sibling, ben.id)).toBeUndefined();
    expect(desks.readingNote(t, ben, [followUp, correction])).toStartWith(desks.RECHECK_REPLY);
    expect(held(ben.id, desks.replyContext(t))).toEqual([false, false]); expect(desks.unreadBeforeReply(t, ben.id)).toBeUndefined();
    t.turnList.splice(-3);
    // other agents overtake two drafts at most; saying nothing is no draft
    const overtaken = (who: string, x: any, text?: string) => { const before = desks.replyContext(t); t.turnList.push(x); const r = held(who, before, text); t.turnList.pop(); return r; };
    for (const who of [ben.id, "agent"]) {
      const tag = who === ben.id ? "@Benno" : "@Claude-Code";
      expect(overtaken(who, says(ann, "one"), "(no reply)")).toEqual([true, false]);
      for (const text of ["two", "three"]) expect(overtaken(who, says(ann, text))).toEqual([true, false]);
      expect(overtaken(who, person("Stop"))).toEqual([true, false]); expect(overtaken(who, says(ann, `${tag} that is wrong`))).toEqual([true, false]); // always read first
      expect(overtaken(who, says(ann, "four"))).toEqual([false, true]); expect(desks.unreadBeforeReply(t, who)).toBeUndefined();
      expect(overtaken(who, says(ann, "five"))).toEqual([true, false]); expect(held(who, desks.replyContext(t))).toEqual([false, false]); // counted anew
    }
    expect(chat.saidHere([says(ben, "Late", { overtaken: true })])).toBe("Benno (written before the latest messages): Late");

    const nod = says(ann, "👍"); expect(desks.keptQuiet(t, nod, ann, hey)).toBe(true); expect([nod.quiet, nod.blocks, hey.reacts[0].id]).toEqual([true, [], ann.id]);
    const heart = says(ann, "❤️"); desks.keptQuiet(t, heart, ann, ask); expect(ask.reacts[0]).toMatchObject({ id: ann.id, on: "ask" });
    const silent = says(ann, "(no reply)"); expect(desks.keptQuiet(t, silent, ann, hey)).toBe(true);
    const words = says(ann, "A point."); words.blocks.push({ k: "tool", id: "x", name: "Edit", input: "{}", status: "ok", output: "" }); // it wrote a note after its answer
    expect(desks.keptQuiet(t, words, ann, hey)).toBe(false); expect(words.blocks[0].text).toBe("A point.");

    expect(chat.kit.summary(t).participants?.map((p) => p.name)).toEqual(["Claude Code", "Annika", "Benno"]); // seats from before, long past their time: they still count
    expect(desks.mayRead(t, ann.id, [hey])).toBe(true);
    for (let i = 0; i < 40; i++) t.turnList.push(says(ann, "again"));
    expect(desks.mayRead(t, ann.id, [hey])).toBe(true); // no limit
    for (const state of ["error", "stopped"]) { t.turnList.push(says(ben, "", { state })); expect(desks.mayRead(t, ben.id, [hi])).toBe(false); } // it waits for the person
    expect(desks.mayRead(t, ben.id, [person("go on")])).toBe(true);
  } finally { chat.kit.threads.delete(id); P.remove(ann.id); P.remove(ben.id); P.setSettings({ enabled: had, updatedAt: Date.now() }); }
});
