import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANNEL_AGENT, CHANNEL_WS, channelName } from "../shared/channel.ts";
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
  expect(v("chat.send", { ...send, ws: "w1" })).toBeNull();
  const call = { op: "desk", q: "call", persona: id, prompt: "p", said: "", heard: "", title: "#a", thread: id, wsName: "" }; expect(validPeerOp({ ...call, channel: true })).toMatchObject({ channel: true }); expect(validPeerOp({ ...call, channel: "x" })).not.toHaveProperty("channel");
});
