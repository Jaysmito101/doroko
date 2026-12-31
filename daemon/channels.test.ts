import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANNEL_AGENT, CHANNEL_WS, changeBoard, channelName, eventText, inColumn } from "../shared/channel.ts";
import { validateRpc } from "../shared/rpc.ts";
import { validPeerOp } from "../shared/peerops.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-channels-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});
const chat = await import("./agentchat.ts"), desks = await import("./desks.ts"), P = await import("./persona.ts"), { hooks } = await import("./chatstate.ts");
const { configDir } = await import("./paths.ts");
mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ agents: { enabled: true, remoteMessages: true } }));
const log = { info() {}, warn() {}, error() {} } as any;
let ann: any, ben: any;
beforeAll(() => {
  hooks.desks = desks as any;
  P.setSettings({ enabled: true, updatedAt: Date.now() });
  [ann, ben] = ["Annika", "Benno"].map((name) => { const p = P.create({ name, voice: "calm", work: ["maps"], field: "maps" }, "you"); P.setHome(p.id, "elsewhere"); return P.get(p.id)!; });
});
const YOU_REF = { id: "you", name: "You" };
const members = (t: { id: string }) => chat.poll(t.id, 0).thread.participants?.map((p) => p.name).sort();

test("a channel's name is short, lower-case and without spaces", () => {
  expect(channelName("  Release  Plans! ")).toBe("release-plans"); expect(channelName("#général")).toBe("général"); expect(channelName("!!")).toBe(""); expect(channelName("a".repeat(90))).toHaveLength(40);
});

test("a channel holds the person and those they invite, with no main agent", () => {
  const t = chat.createChannel(log, { name: "Release Plans", topic: "ship it", agents: [ann.id] });
  expect(t).toMatchObject({ title: "release-plans", ws: CHANNEL_WS, agent: CHANNEL_AGENT, topic: "ship it" }); expect(members(t)).toEqual(["Annika"]);
  expect(chat.list().some((x) => x.id === t.id)).toBe(true); expect(chat.hostIn(chat.kit.threads.get(t.id)!)).toEqual([]);
  expect(() => chat.createChannel(log, { name: "release plans", agents: [] })).toThrow("already a channel"); expect(() => chat.createChannel(log, { name: "x", agents: ["00".repeat(8)] })).toThrow("no session");
  expect(chat.list().some((x) => x.title === "x")).toBe(false);

  chat.setChannel(log, { thread: t.id, agents: [ben.id] }); expect(members(t)).toEqual(["Annika", "Benno"]); expect(chat.kit.threads.get(t.id)!.topic).toBe("ship it");
  chat.setReads(t.id, ben.id, false); expect(members(t)).toEqual(["Annika"]); chat.setChannel(log, { thread: t.id, agents: [ben.id], topic: "" }); expect(members(t)).toEqual(["Annika", "Benno"]); expect(chat.kit.threads.get(t.id)!.topic).toBeUndefined();
  chat.createChannel(log, { name: "other", agents: [] }); expect(() => chat.rename(t.id, "Other")).toThrow("already a channel"); expect(chat.rename(t.id, "New Name").title).toBe("new-name");
});

test("only members read and post there, and a quiet channel stays open", () => {
  const t = chat.createChannel(log, { name: "members", agents: [ann.id] }), full = chat.kit.threads.get(t.id)!, op = (persona: string) => ({ op: "desk", q: "deliver", persona, thread: t.id, id: "ab".repeat(8), kind: "watch", text: "The build is green." }) as any;
  expect(() => desks.serve(log, "elsewhere", op(ben.id))).toThrow("only its members"); expect(desks.serve(log, "elsewhere", op(ann.id))).toEqual({ sent: true });
  expect(full.turnList.at(-1)).toMatchObject({ guest: true, persona: { id: ann.id }, blocks: [{ k: "text", text: "The build is green." }] });
  expect(() => desks.readable(t.id, 4000)).toThrow("no such chat"); expect(() => desks.readable(t.id, 4000, undefined, ben)).toThrow("no such chat"); expect(desks.readable(t.id, 4000, undefined, ann)).toContain("The build is green.");
  full.updatedAt = full.createdAt = 1; expect(chat.kit.resolvedOf(full)).toBeUndefined();
});

test("a message is posted for everyone, nobody is started for it, and a side thread keeps the members", async () => {
  const t = chat.createChannel(log, { name: "talk", topic: "maps", agents: [ann.id, ben.id] }), full = chat.kit.threads.get(t.id)!;
  const r = await chat.converse(log, { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: t.id, prompt: "Who can check the maps?", participate: true });
  const said = full.turnList.find((x) => x.id === r.turn)!; expect(said.message).toEqual({ invited: [] }); expect(Object.keys(full.attendance!).sort()).toEqual([ann.id, ben.id].sort());
  expect(full.turnList.every((x) => x.guest || x.message || x.presence)).toBe(true); expect(desks.meantFor(full, said)).toEqual([]);
  const note = desks.readingNote(full, ann, [said]); expect(note).toContain('channel "#talk"'); expect(note).toContain("whole channel"); expect(note).toContain('"maps"'); expect(note).toContain("Also here: Benno."); expect(note).not.toContain("main agent, which works");
  const side = chat.branch(log, t.id, said.id, undefined, "ask"); expect(side.ws).toBe(CHANNEL_WS);
  await chat.converse(log, { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: side.id, prompt: "Here then", participate: true }); expect(Object.keys(chat.kit.threads.get(side.id)!.attendance!)).toContain(ann.id);
  expect(() => chat.send(log, { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: t.id, prompt: "x" })).toThrow("no agent of its own");
});

test("requests are checked", () => {
  const id = "ab".repeat(8), v = (m: string, p: object) => validateRpc(m as any, p as any) as any;
  expect(v("channel.create", { name: "My Room", agents: [id, id] })).toEqual({ name: "my-room", agents: [id] }); expect(v("channel.create", { name: "!!" })).toBeNull(); expect(v("channel.create", { name: "a", agents: ["x"] })).toBeNull(); expect(v("channel.create", { name: "a", topic: "x".repeat(251) })).toBeNull();
  expect(v("channel.set", { thread: id, topic: " x " })).toEqual({ thread: id, agents: [], topic: "x" }); expect(v("channel.set", { topic: "x" })).toBeNull();
  const send = { ws: CHANNEL_WS, agent: CHANNEL_AGENT, prompt: "hi", thread: id, participate: true };
  expect(v("chat.send", send)).toMatchObject({ thread: id }); for (const bad of [{ thread: undefined }, { participate: undefined }, { agent: "codex" }, { queue: true }, { mentions: ["a.ts"] }]) expect(v("chat.send", { ...send, ...bad })).toBeNull();
  expect(v("chat.send", { ...send, tag: [id] })).toMatchObject({ tag: [id] }); expect(v("chat.send", { ...send, tag: ["not-an-id"] })).toBeNull();
  expect(v("chat.send", { ...send, ws: "w1" })).toBeNull();
  const call = { op: "desk", q: "call", persona: id, prompt: "p", said: "", heard: "", title: "#a", thread: id, wsName: "" }; expect(validPeerOp({ ...call, channel: true })).toMatchObject({ channel: true }); expect(validPeerOp({ ...call, channel: "x" })).not.toHaveProperty("channel");
});

test("an ID-tagged channel message persists its invitee, joins them, and dispatches a read", async () => {
  const t = chat.createChannel(log, { name: "tagged", agents: [ann.id] }), full = chat.kit.threads.get(t.id)!;
  const dispatch = spyOn(desks, "checkConversation").mockImplementation(() => {});
  try {
    const r = await chat.converse(log, { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: t.id, prompt: "Please check this, Benno", participate: true, tag: [ben.id] });
    const said = full.turnList.find((x) => x.id === r.turn)!;
    expect(said.message).toEqual({ invited: [ben.id] });
    expect(chat.poll(t.id, 0).turns.find((x) => x.id === r.turn)?.message?.invited).toEqual([ben.id]);
    expect(desks.meantFor(full, said)).toEqual([ben.id]);
    expect(full.attendance).toHaveProperty(ben.id);
    expect(full.turnList.some((x) => x.presence?.joined && x.presence.people.some((p) => p.id === ben.id))).toBe(true);
    expect(dispatch).toHaveBeenCalledWith(log, full);
    await expect(chat.converse(log, { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: t.id, prompt: "Unknown recipient", participate: true, tag: ["e4".repeat(8)] })).rejects.toThrow("no session yet");
  } finally { dispatch.mockRestore(); chat.del(log, t.id); }
});

test("linked workspaces are scoped to members, inherited in threads and cleared explicitly", async () => {
  const { team, asked } = await import("./team.ts");
  const links = [{ dev: "desk", ws: "app", device: "PC", name: "App", role: "Frontend" }, { dev: "lap", ws: "app", device: "Laptop", name: "App" }];
  const input = { name: "parallel", agents: [ann.id], workspaces: links };
  expect(validateRpc("channel.create", input)).toEqual(input);
  for (const workspaces of [[...links, links[0]], [{ ...links[0], ws: "../app" }], [{ ...links[0], role: "a\nb" }], [null]]) {
    expect(validateRpc("channel.create", { ...input, workspaces })).toBeNull();
  }
  const t = chat.createChannel(log, input);
  const at = (id: string, p: typeof ann) => team(log, chat.kit.threads.get(id)!, () => "x", { persona: p.id, name: p.name, left: 0 });
  expect(chat.poll(t.id, 0).thread.channelWorkspaces).toEqual(links);
  await expect(at(t.id, ben).workspaces()).rejects.toThrow("only channel members");
  const msg = await chat.converse(log, { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: t.id, prompt: "Split the work", participate: true });
  const side = chat.branch(log, t.id, msg.turn!, undefined, "ask");
  chat.setChannel(log, { thread: t.id, agents: [], topic: "Updated" });
  expect(await asked(at(side.id, ann), { do: "workspaces" })).toEqual(links);
  chat.setChannel(log, { thread: t.id, agents: [], workspaces: [] });
  expect(await at(side.id, ann).workspaces()).toEqual([]);
});

test("workspace matches use Git evidence across devices and tolerate unavailable copies", async () => {
  const { channelStatus } = await import("./channelwork.ts");
  const links = ["here", "copy", "fork", "api", "away"].map((dev) => ({ dev, ws: "app", name: "App", device: dev }));
  const rows = await channelStatus(links, "here", async ({ dev }) => {
    if (dev === "away") throw new Error("offline");
    return { repo: true, name: "App", branch: "main", keys: [dev === "copy" ? "here" : dev], commits: [dev === "fork" ? "here" : dev], changes: 0, busy: dev === "copy" };
  });
  expect(rows[0]).toMatchObject({ local: true, matches: [{ dev: "copy", ws: "app", evidence: "shared remote" }, { dev: "fork", ws: "app", evidence: "shared history" }] });
  expect(rows[1]).toMatchObject({ local: false, busy: true });
  expect(rows[3]).toMatchObject({ matches: [] });
  expect(rows[4]).toMatchObject({ unavailable: true });
  expect(rows[0]).not.toHaveProperty("keys");
  expect(rows[0]).not.toHaveProperty("commits");
  expect(validPeerOp({ op: "query", q: "workspaceInfo", ws: "app" })).toMatchObject({ ws: "app" });
  expect(validPeerOp({ op: "query", q: "workspaceInfo", ws: "../app" })).toBeNull();
});

test("Done requires configured roles to approve the current revision", async () => {
  const { channelFlow } = await import("./channelflow.ts");
  const rules = { reviews: 1, owner: true, reviewers: [ben.id] };
  const linked = { name: "App", device: "Desk", dev: "desk", ws: "app" };
  const a = chat.createChannel(log, { name: "reviewed", workspaces: [linked], agents: [ann.id, ben.id], rules });
  const t = chat.kit.threads.get(a.id)!;
  const author = { id: ann.id, name: ann.name }, reviewer = { id: ben.id, name: ben.name };
  chat.setCard(t, { title: "Improve the maps" }, author);
  const card = t.board![0]!;
  const rev = { ...linked, no: 1, run: "aa".repeat(8), by: author, at: Date.now(), files: ["map.ts"], summary: "Update maps", base: "a".repeat(40), head: "b".repeat(40), bytes: 10 };
  card.flow = { revisions: [rev], active: rev };
  const input = { card: card.id, revision: 1 };
  expect(() => chat.setCard(t, { id: card.id, state: "done" }, YOU_REF)).toThrow("Release");
  expect(() => chat.setChannel(log, { thread: t.id, agents: [], workspaces: [] })).toThrow("Release");
  delete card.flow.active;
  await expect(channelFlow(log, t, { action: "review", ...input, pass: true, text: "Looks good" }, author)).rejects.toThrow("somebody else");
  await channelFlow(log, t, { action: "comment", ...input, file: "map.ts", line: 1, side: "after", text: "Could this cover rivers?" }, reviewer);
  const comment = card.flow.reviews![1]!.comments[0]!;
  await channelFlow(log, t, { action: "comment", ...input, parent: comment.id, text: "Covered in the new fixture." }, author);
  await channelFlow(log, t, { action: "resolve", ...input, comment: comment.id, resolved: true }, reviewer);
  expect(comment.resolved).toBe(true);
  expect(card.flow.reviews![1]!.comments).toHaveLength(2);
  await channelFlow(log, t, { action: "review", ...input, pass: true, text: "Looks good" }, reviewer);
  expect(() => chat.setCard(t, { id: card.id, state: "done" }, author)).toThrow("your approval");
  await channelFlow(log, t, { action: "review", ...input, pass: true, text: "Approved" }, YOU_REF);
  expect(t.board![0]!.state).toBe("done"); // nothing is missing: it moves by itself
  chat.setCard(t, { id: card.id, state: "review" }, YOU_REF);
  t.board![0]!.flow!.revisions!.push({ ...rev, no: 2 });
  expect(() => chat.setCard(t, { id: card.id, state: "done" }, author)).toThrow("review approval"); expect(chat.setCard(t, { id: card.id, state: "done" }, YOU_REF)[0]!.state).toBe("done"); // the person decides
});

test("tunnels are available to channel workers and still require the person", async () => {
  const { seenBy } = await import("./bridge/registry.ts");
  const { approve } = await import("./bridge/capabilities/ask.ts");
  const s = { hooks: { mind: {}, channelWork: true } } as any;
  expect(seenBy("tunnel", s)).toBeDefined();
  for (const action of ["open", "expose", "close", "unexpose"]) {
    await expect(approve(s, "tunnel-" + action + ":3000", "Allow?")).rejects.toThrow("approval");
  }
  expect(seenBy("tunnel", { hooks: { mind: {} } } as any)).toBeUndefined();
});

test("the board: the person and the members add, take and move cards", async () => {
  const { team, asked } = await import("./team.ts"), t = chat.createChannel(log, { name: "board", agents: [ann.id, ben.id] }), full = chat.kit.threads.get(t.id)!, as = (p: any, at = full) => team(log, at, () => "x", { persona: p.id, name: p.name, left: 0 });
  expect(chat.poll(t.id, 0).thread.board).toEqual([]); expect(await as(ann).board({})).toBe("The board is empty.");
  expect(await as(ann).board({ title: "Build the tiles", who: "me" })).toMatch(/^- #1 \[todo\] Annika: Build the tiles -> Annika starts it$/); const id = full.board![0]!.id;
  await asked(as(ann), { do: "board", input: { id, state: "doing", note: "half way" } }); expect(full.board![0]).toMatchObject({ state: "doing", note: "half way", who: { id: ann.id } });
  await expect(as(ben).board({ id, who: "me" })).rejects.toThrow("Annika is working on that card"); await expect(as(ben).board({ id: "999", state: "done" })).rejects.toThrow("not on the board"); await expect(as(ben).board({ title: "x", who: "Carla" })).rejects.toThrow("member of this channel"); await expect(as(ben).board({ state: "done" })).rejects.toThrow("needs a title");
  await expect(asked(as(ann), { do: "board", input: { id, state: "gone" } })).rejects.toThrow("invalid"); await expect(asked(as(ann), { do: "board", input: { title: "a".repeat(200) } })).rejects.toThrow("invalid");

  const before = full.turnList.length; await chat.personsCard(log, { thread: t.id, title: "Check the logs" }); expect(full.turnList).toHaveLength(before);
  const logs = full.board![1]!.id; await as(ben).board({ id: logs, state: "doing" }); expect(full.board![1]!.who!.name).toBe("Benno"); // nobody's: whoever starts has it
  await chat.personsCard(log, { thread: t.id, title: "Write the notes", who: ben.id }); expect(full.turnList.at(-1)!.prompt).toContain('@Benno card #3 on the board is yours: "Write the notes"');
  await expect(chat.personsCard(log, { thread: t.id, title: "x", who: "00".repeat(8) })).rejects.toThrow("not in this channel");
  const note = desks.readingNote(full, ann, []); expect(note).toContain(`- #${logs} [doing] Benno: Check the logs`); expect(note).not.toContain("half way");

  const side = chat.branch(log, t.id, full.turnList.at(-1)!.id, undefined, "ask"), inside = chat.kit.threads.get(side.id)!; await as(ann, inside).board({ id, state: "done", note: "412 tiles" });
  expect(full.board![0]).toMatchObject({ state: "done", note: "412 tiles" }); expect(inside.board).toBeUndefined(); expect(chat.poll(side.id, 0).thread.board).toBeUndefined(); expect(desks.readingNote(full, ann, [])).not.toContain("Build the tiles");
  await chat.personsCard(log, { thread: t.id, id, remove: true }); expect(full.board).toHaveLength(2);
  const other = chat.createChannel(log, { name: "elsewhere", agents: [ann.id] }); expect(chat.kit.threads.get(other.id)!.board).toBeUndefined();
  const plain = { ...full, id: "cd".repeat(8), ws: "w1", board: undefined }; chat.kit.threads.set(plain.id, plain as any); await expect(as(ann, plain as any).board({})).rejects.toThrow("only a channel"); chat.kit.threads.delete(plain.id);
});

test("cancelled cards keep revisions, cannot restart or review, and cannot be cancelled while a worker is active", async () => {
  const { channelFlow } = await import("./channelflow.ts"), { due } = await import("./followup.ts"), created = chat.createChannel(log, { name: "cancel", agents: [ann.id, ben.id], workspaces: [{ dev: "desk", ws: "app", name: "App", device: "PC" }] }), t = chat.kit.threads.get(created.id)!, actor = { id: ann.id, name: ann.name }, reviewer = { id: ben.id, name: ben.name };
  const before = chat.setCard(t, { title: "Keep the patch", state: "review", who: actor }, YOU_REF)[0]!;
  const revision = { dev: "desk", ws: "app", name: "App", device: "PC", run: "aa".repeat(8), by: actor, no: 1, at: Date.now(), summary: "Saved work", base: "a".repeat(40), head: "b".repeat(40), bytes: 10, files: ["map.ts"], own: true as const, branch: "card/1-keep-the-patch" };
  before.flow = { revisions: [revision], reviews: { 1: { comments: [], decisions: [{ by: reviewer, at: 1, pass: true, text: "Approved" }] } }, copy: { dev: "desk", ws: "app" } };
  const messages = t.turnList.length;
  await chat.personsCard(log, { thread: t.id, id: before.id, state: "cancelled" });
  const cancelled = t.board!.find((c) => c.id === before.id)!;
  expect(cancelled).toMatchObject({ state: "cancelled", flow: { revisions: [revision], copy: { dev: "desk", ws: "app" } } });
  expect(t.turnList).toHaveLength(messages);
  expect(due(t, cancelled, Date.now() + 60 * 60_000)).toBeUndefined();
  expect((await channelFlow(log, t, { action: "detail", card: before.id }, YOU_REF) as any).card).toMatchObject({ state: "cancelled", flow: { revisions: [revision], reviews: { 1: { decisions: [{ by: reviewer, pass: true, text: "Approved" }] } } } });
  expect(await channelFlow(log, t, { action: "detail", card: before.id }, actor)).toMatchObject({ state: "cancelled", revisions: [{ no: 1, summary: "Saved work" }], review: { revision: 1, decisions: [{ pass: true, text: "Approved" }] } });
  const { team } = await import("./team.ts"), agentBoard = team(log, t, () => "x", { persona: ann.id, name: ann.name, left: 0 });
  expect(await agentBoard.board({ id: before.id })).toContain("[cancelled]");
  await expect(channelFlow(log, t, { action: "start", card: before.id, text: "Continue" }, actor, { agent: "codex" })).rejects.toThrow("cancelled card cannot be started");
  await expect(channelFlow(log, t, { action: "review", card: before.id, pass: true, text: "Late approval" }, reviewer)).rejects.toThrow("cancelled card cannot be reviewed");
  await expect(channelFlow(log, t, { action: "comment", card: before.id, revision: 1, text: "Late comment" }, reviewer)).rejects.toThrow("cancelled card cannot be reviewed");
  await expect(channelFlow(log, t, { action: "merge", card: before.id }, YOU_REF)).rejects.toThrow("cancelled card cannot be merged");
  expect(cancelled.state).toBe("cancelled"); expect(cancelled.flow!.reviews![1]!.decisions).toHaveLength(1); expect(cancelled.flow!.copy).toEqual({ dev: "desk", ws: "app" });
  expect(() => chat.setCard(t, { id: before.id, state: "done" }, YOU_REF)).toThrow("stay closed");
  expect(() => chat.setCard(t, { id: before.id, remove: true }, YOU_REF)).toThrow("stay closed");

  const running = chat.setCard(t, { title: "Still running", state: "doing", who: actor }, YOU_REF)[1]!;
  running.flow = { active: { run: "bb".repeat(8), name: "App", device: "PC", dev: "desk", ws: "app", by: actor } };
  await expect(chat.personsCard(log, { thread: t.id, id: running.id, state: "cancelled" })).rejects.toThrow("Release the workspace claim");
  expect(running.state).toBe("doing");
  delete running.flow.active;
  chat.del(log, t.id);
});

test("the notes of a channel: any member adds, reads, edits and deletes them, also from a side thread or another device", async () => {
  const { team, asked } = await import("./team.ts"), { channelFlow } = await import("./channelflow.ts"), t = chat.createChannel(log, { name: "notes", agents: [ann.id, ben.id] }), full = chat.kit.threads.get(t.id)!;
  const as = (p: any, at = full) => team(log, at, () => "x", { persona: p.id, name: p.name, left: 0 });
  expect(await as(ann).notes({})).toBe("This channel has no notes."); expect(chat.poll(t.id, 0).thread.notes).toBe(0);
  await as(ann).notes({ title: "Port", text: "it is 8080" }); const id = full.shared![0]!.id;
  expect(await as(ben).notes({})).toBe(`- ${id} "Port" (Annika)`); expect(await as(ben).notes({ id })).toContain("it is 8080");
  await asked(as(ben), { do: "notes", input: { id, text: "it is 9090" } }); expect(full.shared).toMatchObject([{ id, title: "Port", text: "it is 9090", by: { id: ben.id } }]);
  await expect(as(ann).notes({ title: "port", text: "x" })).rejects.toThrow(id); await expect(as(ann).notes({ title: "Only a title" })).rejects.toThrow("needs a title and a text");
  await expect(as(ann).notes({ id: "00".repeat(8), text: "x" })).rejects.toThrow("not there"); await expect(as(ann).notes({ delete: true })).rejects.toThrow("which note");
  await expect(asked(as(ann), { do: "notes", input: { title: "a".repeat(81), text: "x" } })).rejects.toThrow("invalid"); await expect(asked(as(ann), { do: "notes", input: { id, delete: "yes" } })).rejects.toThrow("invalid");
  expect(desks.readingNote(full, ann, [])).toContain('"Port"'); expect(((await channelFlow(log, full, { action: "skill" }, { id: ann.id, name: ann.name })) as any).notes).toMatchObject([{ id, title: "Port" }]);
  await chat.personsCard(log, { thread: t.id, title: "Go", who: ben.id }); const side = chat.branch(log, t.id, full.turnList.at(-1)!.id, undefined, "ask"), inside = chat.kit.threads.get(side.id)!;
  await as(ann, inside).notes({ title: "Schema", text: "v2" }); expect(full.shared!.map((n) => n.title)).toEqual(["Schema", "Port"]); expect(inside.shared).toBeUndefined(); expect(chat.poll(t.id, 0).thread.notes).toBe(2);
  await as(ben, inside).notes({ id, delete: true }); expect(full.shared!.map((n) => n.title)).toEqual(["Schema"]);
  for (let i = 1; i < 30; i++) await as(ann).notes({ title: `n${i}`, text: "x" }); await expect(as(ann).notes({ title: "one more", text: "x" })).rejects.toThrow("at most 30"); expect(full.shared).toHaveLength(30);
  const plain = { ...full, id: "ce".repeat(8), ws: "w1", shared: undefined }; chat.kit.threads.set(plain.id, plain as any); await expect(as(ann, plain as any).notes({})).rejects.toThrow("only a channel"); chat.kit.threads.delete(plain.id);
});
test("a full board lets go of what was finished first, never of open work", () => {
  const card = (n: number, state: "todo" | "done") => ({ id: String(n).padStart(6, "0"), title: `c${n}`, state, at: 1000 - n }), full = Array.from({ length: 100 }, (_, n) => card(n, n < 98 ? "todo" : "done"));
  const next = changeBoard(full, { title: "new" }, YOU_REF, 5000, "7"); expect(next).toHaveLength(100); expect(next.some((c) => c.title === "c99")).toBe(false); expect(next.some((c) => c.title === "c98")).toBe(true);
  expect(() => changeBoard(full.map((c) => ({ ...c, state: "todo" as const })), { title: "new" }, YOU_REF, 5000, "7")).toThrow("full");
  const two = changeBoard(changeBoard([], { title: "later" }, YOU_REF, 1, "1"), { title: "now", priority: "urgent" }, YOU_REF, 2, "2"); expect(inColumn(two, "todo").map((c) => c.title)).toEqual(["now", "later"]); expect(changeBoard(two, { id: "2", priority: null }, YOU_REF, 3, "3")[1]!.priority).toBeUndefined();
  const v = (p: object) => validateRpc("channel.card" as any, { thread: "ab".repeat(8), ...p } as any) as any;
  expect(v({ title: "x", who: "you" })).toMatchObject({ title: "x", who: "you" }); expect(v({ id: "7", who: "", note: "a\nb" })).toMatchObject({ who: "", note: "a\nb" });
  for (const bad of [{}, { title: " " }, { title: "a\nb" }, { id: "0x" }, { remove: true }, { title: "x", state: "constructor" }, { title: "x", priority: "toString" }, { title: "x", who: "Annika" }, { id: "7", note: "n".repeat(1001) }]) expect(v(bad)).toBeNull();
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(300_000, 7)]);
test("cards carry screenshots, videos and documents, which go with them", async () => {
  const { receive, removeFile } = await import("./chatfiles.ts"), up = Array.from({ length: 5 }, () => crypto.randomUUID().replace(/-/g, "").slice(0, 16)), { team, asked } = await import("./team.ts"), rooms = await import("./rooms.ts"), { existsSync, readFileSync } = await import("node:fs");
  const send = (n: number, name: string, buf: Buffer) => { const id = up[n]!, size = 144 * 1024, total = Math.ceil(buf.length / size); for (let i = 0; i < total; i++) receive(id, name, i, total, buf.subarray(i * size, (i + 1) * size).toString("base64")); return id; };
  const t = chat.createChannel(log, { name: "files", agents: [ann.id] }), full = chat.kit.threads.get(t.id)!;
  await chat.personsCard(log, { thread: t.id, title: "Fix the header", who: ann.id, add: [send(1, "shot.png", PNG), send(2, "bug.mp4", MP4)] });
  const card = full.board![0]!, [shot, clip] = card.files!; expect(card.files!.map((f) => [f.kind, f.name])).toEqual([["image", "shot.png"], ["video", "bug.mp4"]]);
  expect(full.turnList.at(-1)!).toMatchObject({ attachments: [{ id: shot!.id, mime: "image/png" }] }); expect(full.turnList.at(-1)!.prompt).toContain("Files on the card: shot.png, bug.mp4"); expect(desks.readingNote(full, ann, [])).toContain("[files: shot.png, bug.mp4]");
  expect(chat.media(clip!.id).size).toBe(MP4.length); const stray = chat.saveMedia(PNG, "stray.png").id; expect(() => chat.media(stray)).toThrow("unknown media"); expect(() => chat.image(stray)).toThrow("unknown image"); chat.pruneUploads(Date.now() + 9e9); expect(chat.media(clip!.id).kind).toBe("video");
  await expect(chat.personsCard(log, { thread: t.id, id: card.id, add: [send(3, "run.exe", Buffer.from("MZ\0\0"))] })).rejects.toThrow("unsupported"); expect(() => receive(up[3]!, "x", 0, 1, "aGk=")).not.toThrow(); removeFile(up[3]!); // the upload had been cleaned away

  // an agent: what is on its reply or in its home, and looking at what is there
  const file = (f: string) => { if (f !== "after.png") throw new Error("no such file"); const { ext: _e, ...x } = chat.saveMedia(PNG, f); return x; };
  const me = team(log, full, () => "x", { persona: ann.id, name: "Annika", left: 0, file }); expect(await me.board({ id: card.id, state: "done", file: "after.png" })).toContain("[files: shot.png, bug.mp4, after.png]");
  await expect(me.board({ id: "999", file: "after.png" })).rejects.toThrow("which card"); await expect(me.board({ id: card.id, file: "no.png" })).rejects.toThrow("no such file"); await expect(me.asset({ id: card.id, file: "nope" })).rejects.toThrow("shot.png, bug.mp4"); expect(await asked(me, { do: "asset", input: { id: card.id, file: "BUG.mp4" } })).toMatchObject({ id: clip!.id });
  const got = await desks.pulled(async (offset) => { const b = MP4.subarray(offset, offset + 100_000); return { size: MP4.length, data: b.toString("base64") }; }); expect(got.equals(MP4)).toBe(true);
  for (const bad of [{ size: 1e9, data: "aGk=" }, { size: 5, data: "" }, { size: 1, data: "aGVsbG8=" }, {}]) await expect(desks.pulled(async () => bad)).rejects.toThrow("whole");
  for (const q of ["asset", "piece"]) expect(() => desks.serve(log, "elsewhere", { op: "desk", q, persona: ann.id, thread: t.id, job: "ab".repeat(8), id: clip!.id, offset: 0 } as any)).toThrow(); // it is answering nowhere
  mkdirSync(rooms.roomOf(ann.id), { recursive: true }); const saved = rooms.roomKeepOnce(rooms.roomOf(ann.id), chat.mediaPath(clip!.id).file, "board/x-bug.mp4"); expect(rooms.roomKeepOnce(rooms.roomOf(ann.id), chat.mediaPath(clip!.id).file, saved.path)).toEqual(saved); expect(readFileSync(join(rooms.roomOf(ann.id), saved.path)).equals(MP4)).toBe(true);

  // gone from the card: gone from the device, unless a message still shows it
  const path = (id: string) => { try { return existsSync(chat.mediaPath(id).file); } catch { return false; } }, after = full.board![0]!.files![2]!.id;
  await chat.personsCard(log, { thread: t.id, id: card.id, drop: [clip!.id] }); expect(path(clip!.id)).toBe(false); await chat.personsCard(log, { thread: t.id, id: card.id, remove: true }); expect(path(after)).toBe(false); expect(path(shot!.id)).toBe(true);
  await chat.personsCard(log, { thread: t.id, title: "Next", add: [send(4, "last.png", PNG)] }); const last = full.board![0]!.files![0]!.id; chat.del(log, t.id); expect(path(last)).toBe(false); expect(path(shot!.id)).toBe(false);

  const v = (p: object) => validateRpc("channel.card" as any, { thread: "ab".repeat(8), ...p } as any) as any, id = "cd".repeat(8);
  expect(v({ id: "7", add: [id], drop: [id] })).toMatchObject({ add: [id], drop: [id] }); expect(v({ id: "7", add: ["../x"] })).toBeNull(); expect(v({ id: "7", add: Array(11).fill(id) })).toBeNull();
  const op = { op: "desk", persona: id, job: id, id, offset: 0 }; expect(validPeerOp({ ...op, q: "piece" })).toEqual({ ...op, q: "piece" } as any); expect(validPeerOp({ ...op, q: "asset" })).toBeNull(); expect(validPeerOp({ ...op, q: "piece", offset: -1 })).toBeNull();
  const small = { id, kind: "image" as const, name: "a.png", mime: "image/png", size: 1 }; expect(() => changeBoard([], { title: "x", add: Array.from({ length: 11 }, (_, n) => ({ ...small, id: String(n) })) }, YOU_REF, 1, "7")).toThrow("at most 10"); expect(() => changeBoard([], { title: "x", add: [{ ...small, size: 6e8 }] }, YOU_REF, 1, "7")).toThrow("500 MB");
});

test("an agent puts what is on its reply or in its home on a card, here and from another device", async () => {
  const rooms = await import("./rooms.ts"), { existsSync } = await import("node:fs"), t = chat.createChannel(log, { name: "proof", agents: [ann.id] }), full = chat.kit.threads.get(t.id)!;
  const home = rooms.roomOf(ann.id), { ext: _e, ...shot } = chat.saveMedia(PNG, "shot.png"); mkdirSync(home, { recursive: true }); writeFileSync(join(home, "clip.mp4"), MP4);
  const turn: any = { id: "aaaaaaaad009", prompt: "", attachments: [], startedAt: 1, endedAt: 0, state: "running", rev: 0, blocks: [{ k: "media", ...shot }] }, d: any = { id: "ef".repeat(8), title: "Annika", ws: "", turnList: [turn], desk: { persona: ann.id, jobs: [] } };
  const r = (job: object): any => ({ turn, job: { id: "cd".repeat(8), kind: "call", thread: t.id, turn: "x", at: 1, prompt: "", said: "", participation: "work", ...job }, place: { t: full, turn }, stopped: false, errands: 0, done: Promise.resolve(), bump() {} });
  const here = desks.teamHere(log, d, r({}), full, true); await here.board({ title: "Proof", file: "shot.png" }); expect(await here.board({ id: "1", file: "clip.mp4" })).toContain("[files: shot.png, clip.mp4]"); expect(full.board![0]!.files![0]!.id).toBe(shot.id);
  await expect(here.board({ id: "1", file: "../policy.json" })).rejects.toThrow("nothing by that name"); const got = await here.asset({ id: "1", file: "clip.mp4" }) as any; expect(got.path).toBe("board/1-clip.mp4"); expect(existsSync(join(home, got.path))).toBe(true);

  const away = r({ remote: { place: { thread: t.id, title: "#proof", ws: "", wsName: "", device: "Far" }, heard: "" } }), there = desks.teamHere(log, d, away, undefined, true), sent = there.board({ id: "1", file: "clip.mp4" });
  for (let i = 0; i < 50 && !away.want; i++) await Bun.sleep(5);
  const { file, name } = away.want.team.input; expect(away.want.team.do).toBe("board"); expect(name).toBe("clip.mp4"); expect([...away.offers.keys()]).toEqual([file]); // that and nothing else can be fetched
  away.want.state = "done"; away.want.report = JSON.stringify("- #1"); expect(await sent).toBe("- #1"); expect(away.offers.size).toBe(0);
  chat.del(log, t.id);
});

test("a card remembers who did what", async () => {
  const { team } = await import("./team.ts"), t = chat.createChannel(log, { name: "history", agents: [ann.id, ben.id] }), full = chat.kit.threads.get(t.id)!, as = (p: any) => team(log, full, () => "x", { persona: p.id, name: p.name, left: 0 });
  await chat.personsCard(log, { thread: t.id, title: "Tiles", priority: "high" }); await as(ann).board({ id: "1", state: "doing" }); await as(ben).board({ id: "1", note: "I can help" }); await as(ann).board({ id: "1", state: "done", note: "412 rebuilt" });
  const said = () => chat.cardHistory(t.id, "1").log.map((e) => `${e.by.name} ${eventText(e)}${e.text ? `: ${e.text}` : ""}`), before = full.board![0]!.at;
  expect(said()).toEqual(["You added it to To do: Tiles", "You set the priority to High", "Annika moved it from To do to Doing", "Annika took it", "Benno wrote a note: I can help", "Annika moved it from Doing to Done", "Annika changed the note: 412 rebuilt"]);
  const look = await as(ben).board({ id: "1" }); expect(look).toContain("The person added it to To do: Tiles"); expect(look).toContain("Annika took it"); expect(full.board![0]!.at).toBe(before); expect(said()).toHaveLength(7); // looking changes nothing
  await chat.personsCard(log, { thread: t.id, id: "1", state: "done" }); expect(said()).toHaveLength(7);
  expect(chat.poll(t.id, 0).thread.board![0]).not.toHaveProperty("log"); expect(() => chat.cardHistory(t.id, "9")).toThrow("not on the board");
  for (let i = 0; i < 80; i++) await as(ben).board({ id: "1", note: `n${i}` }); expect(said()).toHaveLength(60); expect(said()[0]).toContain("You added it"); expect(said().at(-1)).toContain("n79");
});

test("members open threads themselves, under what they are about, and only those in one read it", async () => {
  const { team, asked } = await import("./team.ts"), [carla] = ["Carla"].map((name) => { const p = P.create({ name, voice: "calm", work: ["maps"], field: "maps" }, "you"); P.setHome(p.id, "elsewhere"); return P.get(p.id)!; }) as any[];
  const t = chat.createChannel(log, { name: "threads", agents: [ann.id, ben.id, carla.id] }), full = chat.kit.threads.get(t.id)!, seats = (x: any) => Object.keys(x.attendance ?? {}).sort();
  const say = (p: any, id: string, text: string) => full.turnList.push({ id, prompt: "", attachments: [], startedAt: Date.now(), endedAt: Date.now(), state: "done", via: "round", guest: true, persona: { id: p.id, name: p.name }, blocks: [{ k: "text", text }], rev: ++full.rev } as any);
  const page = { id: "da".repeat(8), title: "own page", ws: "", turnList: [], desk: { persona: ann.id, jobs: [] } } as any, as = (p: any, at = full) => team(log, at, () => "aaaaaaaaae99", { persona: p.id, name: p.name, left: 0, desk: page }), of = (r: any) => chat.kit.threads.get(r.thread)!;
  const mine = (await chat.converse(log, { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: t.id, prompt: "Get the maps ready", participate: true })).turn!; say(ben, "aaaaaaaaae01", "I take the tiles."); full.turnList.push({ id: "aaaaaaaaae99", prompt: "", attachments: [], startedAt: Date.now(), endedAt: 0, state: "running", participating: true, guest: true, persona: { id: ann.id, name: "Annika" }, blocks: [], rev: ++full.rev } as any);

  const one = of(await as(ann).post({ where: "thread", message: "Which zoom levels?" })); expect(one.branch).toMatchObject({ parent: t.id, turn: "aaaaaaaaae01" }); expect(seats(one)).toEqual([ann.id, ben.id].sort()); expect(one.turnList.at(-1)!.blocks[0]).toMatchObject({ text: "Which zoom levels?" });
  desks.bringGuests(one); expect(seats(one)).not.toContain(carla.id); expect(of(await as(ben).post({ where: "thread", under: "me", message: "All of them" })).id).toBe(one.id); // the same thread
  expect(chat.branch(log, t.id, "aaaaaaaaae01").id).toBe(one.id); // the person's click opens that one too
  await as(ben, one).post({ where: "main", message: "Tiles: all levels, done by noon." }); expect(page.turnList).toEqual([]); expect(full.turnList.at(-1)!.blocks[0]).toMatchObject({ text: "Tiles: all levels, done by noon." }); const deeper = of(await as(ben, one).post({ where: "thread", title: "Tile colours", message: "x" })); expect(deeper).toMatchObject({ title: "↳ Tile colours", branch: { parent: one.id } }); expect(seats(deeper)).toEqual([ben.id, ann.id].sort());
  desks.callNamed(one, "@Carla can you check?", ben.id); expect(seats(one)).toContain(carla.id); expect(full.turnList.filter((x) => x.presence)).toHaveLength(3); // she was a member: nothing to announce

  const two = of(await asked(as(ann), { do: "post", input: { where: "thread", under: "person", message: "@Carla, a detail" } })); expect(two.branch!.turn).toBe(mine); expect(seats(two)).toEqual([ann.id, carla.id].sort()); await expect(as(ann).post({ where: "thread", under: "@Nobody", message: "x" })).rejects.toThrow('"under"');
  const note = desks.readingNote(full, ann, []), inside = desks.readingNote(one, ann, []); expect(note).toContain("You are here: #threads (the channel itself)"); expect(inside).toContain(`You are here: #threads > `); expect(inside).toContain("<- you are here"); expect(inside).toContain("Your reply is posted in this thread");
  chat.del(log, t.id);
});

test("members read at the same time, up to three; those the message is for go first, and a held draft is read again alone", async () => {
  expect(desks.mustWait({ again: false, after: false }, [])).toBe(false); expect(desks.mustWait({ again: true, after: true }, [])).toBe(false);
  const team = ["Carla", "Dora", "Emil", "Fred"].map((name) => { const p = P.create({ name, voice: "calm", work: ["maps"], field: "maps" }, "you"); P.setHome(p.id, "elsewhere"); return P.get(p.id)!; }), [c, d, e, f] = team as [any, any, any, any];
  /** A channel where some are reading already: whether another one starts beside them. */
  const joins = async (name: string, reading: any[], prompt: string, before?: (t: any) => void) => {
    const t = chat.kit.threads.get(chat.createChannel(log, { name, agents: [...reading.map((p) => p.id), f.id] }).id)! as any, now = Date.now(), base = { attachments: [], startedAt: now, blocks: [], rev: 1 };
    t.turnList.push({ ...base, id: "a".repeat(12), prompt, endedAt: now, state: "done", quiet: true, message: { invited: [] } });
    for (const [i, p] of reading.entries()) t.turnList.push({ ...base, id: `${i}`.repeat(12), prompt: "", endedAt: 0, state: "running", via: "round", quiet: true, guest: true, participating: true, persona: { id: p.id, name: p.name } });
    before?.(t); desks.checkConversation(log, t, 100); await Bun.sleep(300);
    const started = t.turnList.some((x: any) => x.participating && x.persona?.id === f.id); chat.del(log, t.id); return started;
  };
  try {
    expect(await joins("two", [c, d], "What do you all think?")).toBe(true);
    expect(await joins("three", [c, d, e], "What do you all think?")).toBe(false);
    expect(await joins("named", [c], "Carla, what do you think?")).toBe(false);
    expect(await joins("both", [c], "Carla and Fred, what do you think?")).toBe(true);
    expect(await joins("again", [c], "What do you all think?", (t) => desks.holdStaleReply(t, c.id, new Set(), [], t.turnList[0]))).toBe(false); // she reads again
    expect(await joins("held", [c], "What do you all think?", (t) => desks.holdStaleReply(t, f.id, new Set(), [], t.turnList[0]))).toBe(false); // he would
    expect(await joins("alone", [], "What do you all think?", (t) => desks.holdStaleReply(t, f.id, new Set(), [], t.turnList[0]))).toBe(true);
  } finally { for (const p of team) P.remove(p.id); }
});

test("a poll: agents and the person ask, vote and close, and the result is posted once everybody voted", async () => {
  const { team, asked } = await import("./team.ts"), { personsPoll } = await import("./polls.ts"), { channelFlow } = await import("./channelflow.ts"), { poll: action } = await import("./bridge/capabilities/team.ts");
  const t = chat.createChannel(log, { name: "polls", agents: [ann.id, ben.id] }), full = chat.kit.threads.get(t.id)!, as = (p: any, at = full) => team(log, at, () => "x", { persona: p.id, name: p.name, left: 0 });
  const said = () => full.turnList.map((x) => x.prompt || x.blocks.flatMap((b) => b.k === "text" ? [b.text] : []).join("")).filter((x) => x.startsWith("Poll #") || x.startsWith("Every")), get = (id: string, at = full) => at.turnList.flatMap((x) => x.blocks).find((b) => b.k === "poll" && b.id === id) as any;
  expect(await as(ann).poll({})).toBe("This channel has no polls.");
  // an agent asks, with its own vote
  expect(await as(ann).poll({ question: "Tabs or spaces?", options: ["Tabs", "Spaces"], picks: [0] })).toContain("1. Tabs: 1 (Annika)");
  expect(full.turnList.at(-1)).toMatchObject({ guest: true, persona: { id: ann.id } }); expect(said()).toEqual(["Poll #1: Tabs or spaces?\n1. Tabs\n2. Spaces"]);
  const note = desks.readingNote(full, ben, []); expect(note).toContain("- #1 Tabs or spaces? 1. Tabs 2. Spaces (you have not voted)"); expect(note).toContain("To settle a real choice, start a poll"); expect(desks.readingNote(full, ann, [])).toContain("(you voted 1)");
  const live = await channelFlow(log, full, { action: "skill" }, { id: ann.id, name: ann.name }) as any; expect(live.openPolls).toEqual([{ id: "1", question: "Tabs or spaces?", votes: 1 }]); expect(live.tools.join(" ")).toContain("preferred way to vote");
  await expect(as(ben).poll({ id: "1", picks: [0, 1] })).rejects.toThrow("only one"); await expect(as(ben).poll({ id: "1", picks: [4] })).rejects.toThrow("from 1 to 2"); await expect(as(ben).poll({ id: "1", close: true })).rejects.toThrow("only who asked"); await expect(as(ben).poll({ id: "7", picks: [0] })).rejects.toThrow("no such poll");
  // from another device; all agents voted: the one that asked hears of it, once
  await asked(as(ben), { do: "poll", input: { id: "1", picks: [1] } }); expect(said()).toHaveLength(2); expect(said()[1]).toContain("the person not yet"); expect(get("1").closedAt).toBeUndefined();
  await as(ben).poll({ id: "1", picks: [0] }); expect(said()).toHaveLength(2); expect(get("1").votes).toHaveLength(2);
  personsPoll(log, t.id, { id: "1", picks: [0] }); expect(get("1").closedAt).toBeGreaterThan(0); expect(said().at(-1)).toBe("Poll #1 is closed. Tabs: 3."); await expect(as(ben).poll({ id: "1", picks: [1] })).rejects.toThrow("closed");
  // the person asks; a name in it calls nobody in particular
  personsPoll(log, t.id, { question: "Should Annika ship it?", options: ["Yes", "No"], multi: true }); const mine = full.turnList.at(-1)!; expect(mine.message).toEqual({ invited: [], poll: true }); expect(desks.meantFor(full, mine)).toEqual([]);
  personsPoll(log, t.id, { id: "2", picks: [0, 1] }); personsPoll(log, t.id, { id: "2", picks: [] }); expect(get("2").votes).toEqual([]); personsPoll(log, t.id, { id: "2", close: true }); expect(said().at(-1)).toBe("Poll #2 is closed. no votes.");
  // in a side thread the numbers go on, and it is found from the channel
  const side = chat.branch(log, t.id, mine.id, undefined, "ask"), inside = chat.kit.threads.get(side.id)!; await as(ann, inside).poll({ question: "Here?", options: ["a", "b"] }); expect(get("3", inside)).toBeDefined(); expect(await as(ben).poll({ id: "3", picks: [1] })).toContain("2. b: 1 (Benno)");
  // what an agent types
  const calls: any[] = [], run = (i: any) => action.run({ used: new Map(), hooks: { team: { poll: async (q: any) => { calls.push(q); return ""; } } } } as any, i);
  await run({ id: "#3", vote: "1, 2" }); await run({ question: "Q", options: ["a", "b"], multiple: true, vote: "2" }); await run({ id: "3" }); await run({}); await run({ id: "3", close: true });
  expect(calls).toEqual([{ id: "3", picks: [0, 1] }, { question: "Q", options: ["a", "b"], multi: true, picks: [1] }, { id: "3" }, {}, { id: "3", close: true }]);
  for (const bad of [{ id: "3", vote: "yes" }, { question: "Q", options: ["a"] }, { question: "Q" }, { vote: "1" }, { id: "3", vote: "0" }]) expect(async () => run(bad)).toThrow("option");
  await expect(asked(as(ann), { do: "poll", input: { id: "3", picks: ["1"] } })).rejects.toThrow("invalid");
  const v = (p: object) => validateRpc("channel.poll" as any, { thread: t.id, ...p } as any) as any;
  expect(v({ id: "1", picks: [0] })).toEqual({ thread: t.id, id: "1", picks: [0] }); for (const p of [{ id: "1" }, { id: "1", picks: [0], close: true }, { id: "1", picks: [99] }, { question: "Q", options: ["A", "a"] }, { question: "Q\n", options: ["a", "b"] }]) expect(v(p)).toBeNull();
  const plain = { ...full, id: "cf".repeat(8), ws: "w1" }; chat.kit.threads.set(plain.id, plain as any); await expect(as(ann, plain as any).poll({})).rejects.toThrow("only a channel"); expect(() => personsPoll(log, plain.id, { id: "1", picks: [0] })).toThrow("unknown channel"); chat.kit.threads.delete(plain.id);
});

test("a card's worker is under its agent, not in the person's chat list, and is no helper to reuse", () => {
  const id = "ee".repeat(8), now = Date.now();
  chat.kit.threads.set(id, { id, agent: "codex", ws: "w1", title: "Channel task.", createdAt: now, updatedAt: now, turns: 0, running: false, rev: 1, turnList: [] } as any);
  expect(chat.list().some((t) => t.id === id)).toBe(true);
  chat.markWorker(id, { id: ann.id, name: ann.name }, { id: "3", title: "Redesign the board" });
  expect(chat.list().some((t) => t.id === id)).toBe(false);
  expect(chat.workers(ben.id)).toEqual([]);
  expect(chat.workers(ann.id)).toMatchObject([{ id, title: "#3 Redesign the board", worker: { persona: ann.id, card: "3" } }]);
  desks.tick(log, now + 8 * 24 * 3600_000); // helpers of agents without a session here go; the work on a card stays
  expect(chat.workers(ann.id)).toHaveLength(1);
  chat.del(log, id);
});

test("a workspace job says whose worker it is, and an older one without that still counts", () => {
  const job = { do: "start", run: "ab".repeat(8), ws: "app", coding: { agent: "codex" }, text: "Do it" }, by = { id: ann.id, name: ann.name }, card = { id: "3", title: "Maps" };
  const op = (more: object) => validPeerOp({ op: "query", q: "workspaceJob", job: { ...job, ...more } });
  expect(op({})).toMatchObject({ job });
  expect(op({ by, card })).toMatchObject({ job: { by, card } });
  expect(op({ by })).toBeNull();
  expect(op({ by, card: { id: "../3", title: "Maps" } })).toBeNull();
  expect(validateRpc("chat.threads", { worker: ann.id })).toEqual({ worker: ann.id });
  expect(validateRpc("chat.threads", { worker: "nobody" })).toBeNull();
});

test("what an agent says on the way is posted in the thread, not only on its own page", () => {
  const full = chat.kit.threads.get(chat.createChannel(log, { name: "on the way", agents: [ann.id, ben.id] }).id)!, who = { id: ann.id, name: ann.name } as any;
  const turn = (blocks: any[]): any => ({ id: "ab".repeat(6), prompt: "", attachments: [], startedAt: 1, endedAt: 0, state: "running", blocks, rev: 0, participating: true });
  const text = (t: string) => ({ k: "text", text: t }), tool = { k: "tool", id: "1", name: "doroko", input: "", status: "ok", output: "", at: 1 };
  const said = () => full.turnList.filter((x) => x.persona?.id === ann.id && x.blocks.length).map((x) => [(x.blocks[0] as any).text, !!x.update]);
  const go = (x: any) => desks.headsUp(full, x, who, x.blocks), open = (x: any, done: boolean) => desks.publicWork(x.blocks, done, false, x).map((b: any) => b.text);

  const early = turn([text("I'm on it."), tool]); go(early); expect(said()).toEqual([]); // nobody asked this one
  full.turnList.push({ id: "cd".repeat(6), prompt: "@Annika how is card 3?", attachments: [], startedAt: Date.now(), endedAt: Date.now(), state: "done", quiet: true, blocks: [], rev: 0, message: { invited: [ann.id] } } as any);
  const work = turn([text("Benno, the worker is done.")]); go(work); expect(said()).toEqual([]); // still a draft
  work.blocks.push(tool); go(work); go(work); expect(said()).toEqual([["Benno, the worker is done.", true]]); // once
  work.blocks.push(text("👍"), tool, text("Published revision 1.")); go(work); expect(said()).toHaveLength(1);
  expect(open(work, false)).toEqual([]); expect(open(work, true)).toEqual(["Published revision 1."]);
  desks.settleHeadsUp(full, work, ann.id, work.blocks); expect(said()).toEqual([]); // the reply takes its place: not two messages
  expect(full.turnList.at(-1)).toMatchObject({ quiet: true, participating: true, blocks: [] }); // which the page hides

  const only = turn([text("I'll fix the note."), tool, text("(no reply)")]); go(only); desks.settleHeadsUp(full, only, ann.id, only.blocks); expect(said()).toEqual([["I'll fix the note.", true]]); // nothing took its place
  const held = turn([text("Looking into it."), tool, text("An old draft")]); go(held); desks.holdHeadsUp(full, held, ann.id); expect(said()).toHaveLength(2);
  const after = turn([text("Here is the answer.")]); desks.settleHeadsUp(full, after, ann.id, after.blocks); expect(said()).toEqual([["I'll fix the note.", true]]); // read on, then answered: once

  const ends = turn([text("Card 3 is ready."), tool]); go(ends); // its last words came before its last step: they are its reply, and stand there once
  expect(open(ends, true)).toEqual([]); desks.settleHeadsUp(full, ends, ann.id, ends.blocks); expect(said().at(-1)).toEqual(["Card 3 is ready.", false]);

  const secret = turn([text("DM: only for you"), tool, text("more of it"), tool]), before = said().length; go(secret);
  expect(said()).toHaveLength(before); expect(open(turn([text("DM: only for you"), tool]), true)).toEqual([]); expect(open(secret, true)).toEqual([]);
});

test("a picture the person attaches reaches an agent on another device, which puts it on a card", async () => {
  const peers = await import("./peerruntime.ts"), rooms = await import("./rooms.ts"), { readFileSync } = await import("node:fs");
  const t = chat.createChannel(log, { name: "pictures", agents: [ann.id] }), full = chat.kit.threads.get(t.id)!, home = rooms.roomOf(ann.id), sent: any[] = []; mkdirSync(home, { recursive: true });
  // both devices are this one: what one asks goes through the same checks to the other
  const link = spyOn(peers, "node").mockReturnValue({ connect: async () => ({ call: async (raw: unknown) => {
    const op = validPeerOp(JSON.parse(JSON.stringify(raw))) as any; expect(op).not.toBeNull();
    if (op.q === "call") { if (op.thread !== t.id) throw new Error("not this test"); sent.push(op); return { job: "cd".repeat(8) }; }
    return op.q === "poll" || op.q === "stop" ? { state: op.q === "stop" ? "stopped" : "running", blocks: [] } : desks.serve(log, "elsewhere", op);
  } }) } as any);
  try {
    const id = chat.upload("a1".repeat(8), 0, 1, PNG.toString("base64")).id!, name = `image-${id.slice(0, 6)}.png`;
    await chat.converse(log, { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: t.id, prompt: "here you go", images: [id], participate: true });
    for (let i = 0; i < 200 && !sent.length; i++) await Bun.sleep(20);
    expect(sent[0].attached).toEqual([{ id, name, mime: "image/png", size: PNG.length, now: true }]); expect(sent[0].heard).toContain(`here you go (attached: ${name})`);

    const turn: any = { id: "aaaaaaaad010", blocks: [] }, d: any = { id: "ef".repeat(8), title: "Annika", ws: "", turnList: [turn], desk: { persona: ann.id, jobs: [] } };
    const r: any = { turn, job: { id: "cd".repeat(8), kind: "call", thread: "", prompt: "", said: "", participation: "work", remote: { place: { thread: t.id, title: "#pictures", ws: "", wsName: "", device: "Far" }, heard: "", attached: sent[0].attached } }, stopped: false, errands: 0, bump() {} };
    const seen = await desks.picturesFor(d, r); expect(seen.missing).toEqual([]); expect(seen.images.map((x) => readFileSync(x.file).equals(PNG))).toEqual([true]);
    const adding = desks.teamHere(log, d, r, undefined, true).board({ title: "Broken board", file: name });
    for (let i = 0; i < 100 && !r.want; i++) await Bun.sleep(5);
    expect(r.want.team.input).toMatchObject({ name }); expect(readFileSync(r.offers.get(r.want.team.input.file)).equals(PNG)).toBe(true); r.want.state = "done"; r.want.report = '"- #1"'; await adding;

    const ask = (over: object) => desks.serve(log, "elsewhere", { op: "desk", q: "asset", persona: ann.id, thread: t.id, job: "cd".repeat(8), id, offset: 0, ...over } as any);
    expect(ask({})).toMatchObject({ size: PNG.length }); const other = chat.upload("a2".repeat(8), 0, 1, PNG.toString("base64")).id!;
    expect(() => ask({ id: other })).toThrow("on no card"); expect(() => ask({ job: "00".repeat(8) })).toThrow("no longer following"); expect(() => ask({ persona: ben.id })).toThrow("no longer following"); // only what it was told of, and only that reply
    rmSync(r.fetched.dir, { recursive: true, force: true });
  } finally { desks.stopIn(log, t.id); await Bun.sleep(1200); link.mockRestore(); chat.del(log, t.id); }
});

test("an agent on this device finds earlier attachments by name, and a message of only a picture is not blank", async () => {
  const t = chat.createChannel(log, { name: "earlier", agents: [ann.id] }), full = chat.kit.threads.get(t.id)!, id = "ab".repeat(8);
  const said = (more: object): any => ({ id: Bun.hash(JSON.stringify(more)).toString(16).slice(0, 12), prompt: "", attachments: [], startedAt: 1, endedAt: 1, state: "done", blocks: [], rev: 0, quiet: true, message: { invited: [] }, ...more });
  full.turnList.push(said({ attachments: [{ id, name: "image-1.png", mime: "image/png", size: 3 }] }), said({ prompt: "add it to the card" }));
  expect(chat.saidHere(full.turnList.slice(-2))).toContain("The person: (attached: image-ababab.png)");
  expect(desks.handedIn(full, [])).toEqual([{ id, name: "image-ababab.png", mime: "image/png", size: 3 }]);
  const op = (attached: unknown) => (validPeerOp({ op: "desk", q: "call", persona: ann.id, prompt: "", said: "", heard: "", title: "x", thread: t.id, wsName: "", attached }) as any).attached;
  const fine = { id, name: "a.png", mime: "image/png", size: 3 }; expect(op([fine])).toEqual([fine]);
  expect(op([{ ...fine, name: "../a.png" }, { ...fine, mime: "image/svg+xml" }, { ...fine, id: "x" }, { ...fine, size: -1 }])).toBeUndefined();
  chat.del(log, t.id);
});

test("an agent writes the person a direct message from a channel, on its own page", () => {
  const t = chat.createChannel(log, { name: "direct", agents: [ann.id] }), full = chat.kit.threads.get(t.id)!, id = "fd".repeat(8);
  const d: any = { id, agent: "codex", ws: "", title: "Annika", createdAt: 1, updatedAt: 1, turns: 0, running: true, rev: 1, turnList: [], desk: { persona: ann.id, jobs: [], heard: {}, workspaces: [], speak: 1, looks: [] } };
  chat.kit.threads.set(id, d);
  const r = (job: object): any => ({ job: { kind: "call", thread: t.id, prompt: "", said: "", ...job }, turn: {} }), before = full.turnList.length;
  expect(desks.directMessage(d, r({}), { hands: true }, "The cap clashes with #3.")).toMatchObject({ sent: true });
  expect(d.turnList).toMatchObject([{ via: "persona", state: "done", persona: { id: ann.id }, blocks: [{ k: "text", text: "The cap clashes with #3." }] }]); expect(full.turnList).toHaveLength(before);
  expect(desks.view().find((x) => x.id === ann.id)?.preview).toBe("The cap clashes with #3.");
  expect(() => desks.directMessage(d, r({ kind: "talk", thread: id }), { hands: true }, "x")).toThrow("just reply"); expect(() => desks.directMessage(d, r({}), { hands: false }, "x")).toThrow("not for this message");
  chat.kit.threads.delete(id); chat.del(log, t.id);
});

test("an agent hears what is said while it works, once, and what it never got holds its reply", async () => {
  const t = chat.createChannel(log, { name: "midwork", agents: [ann.id, ben.id] }), full = chat.kit.threads.get(t.id)! as any, now = Date.now(); let n = 0;
  const person = (prompt: string) => { const x = { id: `${++n}`.repeat(12), prompt, attachments: [], startedAt: now + n, endedAt: now + n, state: "done", quiet: true, blocks: [], rev: 1, message: { invited: [] } }; full.turnList.push(x); return x as any; };
  person("Build it with tabs"); const seen = desks.replyContext(full), d = { id: "de".repeat(8), title: "Annika", agent: "codex", turnList: [], desk: { persona: ann.id } } as any;
  const r = { job: { id: "j", participation: "work", thread: t.id, at: now, prompt: "", said: "" }, turn: { id: "x", startedAt: now, blocks: [] }, stopped: false } as any, mind = desks.mindHooks(log, d, r, { hands: true, where: { channel: true } as any }, seen);
  expect(await mind.news()).toBe(""); person("No, use spaces");
  const news = await mind.news(); expect(news).toContain("No, use spaces"); expect(news).not.toContain("tabs"); expect(news).toContain("work.tell"); expect(await mind.news()).toBe("");
  const draft = { blocks: [{ k: "text", text: "Done" }] } as any; expect(desks.holdStaleReply(full, ann.id, seen, draft.blocks, draft)).toBe(false); // it knew
  r.job.participation = undefined; person("More"); expect(await mind.news()).toBe("");
  // over the network: given, but read only once it says so
  const far = desks.replyContext(full), last = person("And test it"), look = (got: string[]) => desks.conversationUpdates(full, ben.id, 0, far, got);
  expect(look([])).toMatchObject({ ids: [last.id], text: expect.stringContaining("And test it") }); expect(far.has(last)).toBe(false); expect(look([]).ids).toEqual([last.id]);
  expect(look([last.id])).toMatchObject({ ids: [], text: "" }); expect(far.has(last)).toBe(true);
  const op = (got: unknown) => validPeerOp({ op: "desk", q: "updates", persona: ann.id, thread: t.id, job: "ab".repeat(8), after: 0, got } as any); expect(op([last.id])).toMatchObject({ got: [last.id] }); expect(op(["../x"])).toBeNull();
});

test("a running worker is told something: by whose it is or the person, before its next step", async () => {
  const { channelFlow } = await import("./channelflow.ts"), { onWorkspace } = await import("./channelrunner.ts"), { saveConfig } = await import("./config.ts"), { flowInput, workspaceJob } = await import("../shared/channelflow.ts");
  expect(flowInput({ action: "tell", card: "1", text: "Use spaces" })).toEqual({ action: "tell", card: "1", text: "Use spaces" }); expect(flowInput({ action: "tell", card: "1" })).toBeNull();
  expect(workspaceJob({ do: "tell", run: "ab".repeat(8), by: "Annika", text: "x" })).toEqual({ do: "tell", run: "ab".repeat(8), by: "Annika", text: "x" }); expect(workspaceJob({ do: "tell", run: "ab".repeat(8), text: "x" })).toBeNull();
  saveConfig({ deviceId: "abcdefgh12345678" });
  const t = chat.createChannel(log, { name: "telling", agents: [ann.id, ben.id] }), full = chat.kit.threads.get(t.id)! as any, run = "fa".repeat(8), worker = { ...full, id: "fb".repeat(8), ws: "w1", running: true, turnList: [] };
  await chat.personsCard(log, { thread: t.id, title: "Tiles" }); full.board[0].flow = { active: { dev: "abcdefgh12345678", ws: "w1", name: "w", device: "here", run, by: { id: ann.id, name: ann.name } } };
  mkdirSync(join(configDir(), "channel-work"), { recursive: true }); writeFileSync(join(configDir(), "channel-work", run + ".json"), JSON.stringify({ state: "running", thread: worker.id })); chat.kit.threads.set(worker.id, worker);
  const tell = (by: any, text = "Use spaces") => channelFlow(log, full, { action: "tell", card: "1", text }, { id: by.id, name: by.name });
  await expect(tell(ben)).rejects.toThrow("worker: only"); expect(await tell(ann)).toMatchObject({ state: "running" }); await tell(YOU_REF);
  expect(chat.cardHistory(t.id, "1").log.at(-1)).toMatchObject({ what: "told the worker", text: "Use spaces" });
  for (let i = 0; i < 3; i++) await tell(ann); await expect(tell(ann)).rejects.toThrow("last 5");
  worker.running = false; await expect(onWorkspace(log, { do: "tell", run, by: "Annika", text: "x" })).rejects.toThrow("not running any more"); chat.kit.threads.delete(worker.id); rmSync(join(configDir(), "config.json"));
});
