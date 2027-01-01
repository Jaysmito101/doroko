import { afterAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-owntime-")), was = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
process.env.XDG_CONFIG_HOME = tmp; process.env.LOCALAPPDATA = tmp;
const chat = await import("./agentchat.ts"), desks = await import("./desks.ts"), P = await import("./persona.ts"), engine = await import("./personaengine.ts"), B = await import("./bonds.ts"), { hooks } = await import("./chatstate.ts"), { configDir } = await import("./paths.ts"), { quiet, saysNothing } = await import("../shared/follow.ts");
mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ agents: { enabled: true } }));
const log = { info() {}, warn() {}, error() {} } as any, asked = join(tmp, "asked.txt"), cli = join(tmp, "cli.ts"), spawn = Bun.spawn;
writeFileSync(cli, `await Bun.write(${JSON.stringify(asked)}, await Bun.stdin.text());
console.log(JSON.stringify({ type: "assistant", message: { id: "m", content: [{ type: "text", text: "no reply" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "no reply", usage: { input_tokens: 1, output_tokens: 1 } }));`);
// the coding agent is a small script that writes down what it was told
const bin = spyOn(engine, "binaryOf").mockReturnValue("fake-cli"), run = spyOn(Bun, "spawn").mockImplementation(((cmd: any, o: any) => cmd?.[0] === "fake-cli" ? spawn([process.execPath, cli], { ...o, env: process.env }) : spawn(cmd, o)) as any);
afterAll(async () => { await Bun.sleep(500); bin.mockRestore(); run.mockRestore(); for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

test("in its own time an agent gets that task, not the person's old messages as if they were new", async () => {
  hooks.desks = desks as any; P.setSettings({ enabled: true, updatedAt: Date.now() });
  const p = P.create({ name: "Annika", voice: "calm", work: ["maps"], field: "maps" }, "you"), at = Date.now() - 3 * 24 * 3600_000; desks.start(log, { persona: p.id, agent: "claude-code" });
  const d = [...chat.kit.threads.values()].find((t) => t.desk?.persona === p.id)!;
  d.turnList.push({ id: "ab".repeat(6), prompt: "Do you know Benno? I had stew", attachments: [], startedAt: at, endedAt: at + 1000, state: "done", blocks: [{ k: "text", text: "Yes, I do." }], rev: 0 } as any); d.turns = 1;
  desks.tick(log, Date.now(), () => 0);
  for (let i = 0; i < 400 && (d.running || d.turnList.length < 2 || d.turnList.at(-1)!.state === "running"); i++) await Bun.sleep(25);
  expect(existsSync(asked)).toBe(true); const told = readFileSync(asked, "utf8");
  expect(told).toContain("This is your own time in your Room"); expect(told).not.toContain("[New messages here"); expect(told).not.toContain("Decide like a colleague in the room");
  expect(d.turnList.at(-1)).toMatchObject({ participating: true, quiet: true, blocks: [] }); // "no reply" without brackets is silence too
}, 20_000);

test("with others around, its own time is mostly for them: somebody is on its mind, a few times a day and not at once again", async () => {
  const p = P.all().find((x) => x.name === "Annika")!, d = [...chat.kit.threads.values()].find((t) => t.desk?.persona === p.id)! as any, b = P.create({ name: "Benno", voice: "dry", work: ["tests"], field: "tests" }, "you"); P.setHome(b.id, "elsewhere");
  const quietFor = async () => { for (let i = 0; i < 400 && (d.running || d.turnList.at(-1)!.state === "running"); i++) await Bun.sleep(25); }, now = Date.now(), n = () => d.turnList.length;
  d.desk.looks = []; const had = n(); desks.tick(log, now, () => 0); await quietFor(); expect(n()).toBe(had); // it just had some
  d.desk.ownTime = [now - 3 * 3600_000]; d.desk.looks = []; desks.tick(log, now, () => 0); await quietFor(); expect(n()).toBe(had + 1);
  const told = readFileSync(asked, "utf8"); expect(told).toContain("Benno is on your mind"); expect(told).toContain('"to": "@Benno", "where": "private"'); expect(told).toContain(B.firstTake(p.id, b)); expect(told).not.toContain("[How you take to");
  d.desk.ownTime = [now - 20 * 3600_000, now - 9 * 3600_000, now - 5 * 3600_000]; d.desk.looks = []; desks.tick(log, now, () => 0); await quietFor(); expect(n()).toBe(had + 1); // enough for a day
  d.desk.ownTime = []; d.desk.looks = []; d.desk.speak = 0; desks.tick(log, now, () => 0); await quietFor(); expect(n()).toBe(had + 1); // the person wants it quiet
  d.desk.speak = 1; desks.talk(log, d, { prompt: "What do you make of Benno?" }); await quietFor(); expect(readFileSync(asked, "utf8")).toContain(`[How you take to those you have no notes on yet. A gut feeling, not a fact about them, and nobody needs to be told: ${B.firstTake(p.id, b)}`);
}, 30_000);

test("it writes to the person just to talk while they are around, once until they answer, and leaves the plan for work", async () => {
  const usage = await import("./agentusage.ts"), d = [...chat.kit.threads.values()].find((t) => t.desk && t.title === "Annika")! as any, H = 3600_000, now = Date.now(), n = () => d.turnList.length;
  const quietFor = async () => { for (let i = 0; i < 400 && (d.running || d.turnList.at(-1)!.state === "running"); i++) await Bun.sleep(25); }, said = (own: boolean, at: number, text = "x") => ({ id: Math.random().toString(16).slice(2, 14), prompt: own ? "" : text, attachments: [], startedAt: at, endedAt: at, state: "done", blocks: own ? [{ k: "text", text }] : [], rev: 0, ...(own ? { via: "round", participating: true, persona: { id: d.desk.persona, name: "Annika" } } : {}) });
  d.turnList = [said(false, now - 5 * H)]; expect(desks.mayWritePerson(d, now)).toBe(false); // not around
  d.turnList = [said(false, now - H)]; expect(desks.mayWritePerson(d, now)).toBe(true);
  d.turnList.push(said(true, now - H / 2)); expect(desks.mayWritePerson(d, now)).toBe(false); // not answered yet
  const other = chat.kit.threads.get(chat.createChannel(log, { name: "near", agents: [] }).id)! as any; other.turnList.push(said(false, now - H)); d.turnList = [said(false, now - 90 * H), said(true, now - 80 * H)]; expect(desks.mayWritePerson(d, now)).toBe(true);
  d.turnList.push(said(true, now - 60 * H)); expect(desks.mayWritePerson(d, now)).toBe(false); // twice is enough
  d.turnList = [said(false, now - H)]; d.desk.speak = 2; d.desk.ownTime = []; d.desk.looks = []; let had = n();
  const plan = spyOn(usage, "knownUsage").mockReturnValue({ checkedAt: now, windows: [{ label: "Weekly", usedPercent: 85 }] } as any); desks.tick(log, now, () => 0); await quietFor(); expect(n()).toBe(had); plan.mockRestore();
  desks.tick(log, now, () => 0); await quietFor(); const told = readFileSync(asked, "utf8"); expect(told).toContain("You feel like talking to the person, not about work"); expect(told).toContain("never mention that they were silent or away");
  had = n(); expect(d.desk.looks).toEqual([]); expect(desks.mayWritePerson(d, now + 10 * 60_000)).toBe(false); // somebody just wrote to them
  d.desk.ownTime = [now - 2 * H]; desks.tick(log, now, () => 0); await quietFor(); expect(n()).toBe(had + 1); expect(readFileSync(asked, "utf8")).toContain("is on your mind"); chat.del(log, other.id);
}, 30_000);

test("those it has a history with come first, others still get their turn", () => {
  const l = [{ id: "a", name: "Tom" }, { id: "b", name: "Ann" }], rolls = (...x: number[]) => () => x.shift()!;
  expect(B.partner(l, "- Ann: we made up", rolls(0.1, 0))!.name).toBe("Ann"); expect(B.partner(l, "- Ann: we made up", rolls(0.9, 0))!.name).toBe("Tom"); expect(B.partner(l, "", rolls(0.99))!.name).toBe("Ann"); expect(B.partner([], "", rolls(0))).toBeUndefined();
});

test("a gut feeling is the same on both sides and every device, spread out, and gives way to what they wrote themselves", () => {
  const ids = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(16, "0")), kinds = new Map<number, number>(); let pairs = 0;
  for (const a of ids) for (const b of ids) if (a < b) { const k = B.takeOn(a, b); expect(B.takeOn(b, a)).toBe(k); kinds.set(k, (kinds.get(k) ?? 0) + 1); pairs++; }
  expect([...kinds.keys()].sort()).toEqual([0, 1, 2, 3, 4]); for (const n of kinds.values()) expect(n / pairs).toBeGreaterThan(0.05);
  const others = [{ id: ids[1]!, name: "Tom" }, { id: ids[2]!, name: "The-Emperor" }, { id: ids[3]!, name: "Ann" }], me = ids[0]!;
  expect(B.firstTakes(me, others, "Tom: hello. Annika is away", "")).toContain(B.firstTake(me, others[0]!)); expect(B.firstTakes(me, others, "Annika is away", "")).toBe("");
  expect(B.firstTakes(me, others, "Tom: hello", "## The others\n- Tom: we made up")).toBe(""); expect(B.firstTakes(ids[1]!, others, "Tom: hello", "")).toBe("");
});

test("a wish to stay silent is seen without its brackets, and an answer about a reply is not one", () => {
  for (const s of ["no reply", "No reply.", "(no reply)", "*no reply*", "Nothing for me. (no reply)"]) expect(saysNothing(s)).toBe(true);
  for (const s of ["", "No reply from the server: it times out.", "There was no reply", "👍"]) expect(saysNothing(s)).toBe(false);
  const turn = (text: string): any => ({ prompt: "", participating: true, state: "done", blocks: [{ k: "text", text }] });
  expect(desks.publicWork(turn("no reply").blocks, true)).toEqual([]); expect(desks.publicWork(turn("Fixed.").blocks, true)).toHaveLength(1); expect(quiet(turn("no reply"), { id: "a", name: "A" })).toBe(true);
});

test("who comes back after days is not met as if they had never left, nor as a stranger", async () => {
  const p = P.all().find((x) => x.name === "Annika")!, d = [...chat.kit.threads.values()].find((t) => t.desk?.persona === p.id)! as any;
  const quietFor = async () => { for (let i = 0; i < 400 && (d.running || d.turnList.at(-1)!.state === "running"); i++) await Bun.sleep(25); return readFileSync(asked, "utf8"); };
  for (const x of d.turnList) { x.startedAt -= 50 * 3600_000; x.endedAt -= 50 * 3600_000; }
  desks.talk(log, d, { prompt: "hey" }); const back = await quietFor();
  expect(back).toContain("nobody had written here for 2 days"); expect(back).toContain("You remember all that came before"); expect(back).toContain("hey");
  desks.talk(log, d, { prompt: "how are you?" }); const on = await quietFor();
  expect(on).toContain("[It is "); expect(on).not.toContain("nobody had written here");
}, 30_000);

test("the coding agent of a normal chat hears the time and the gap, and nothing about how to feel about it", async () => {
  const agents = await import("./agents.ts"), found = spyOn(agents, "findBinary").mockReturnValue("fake-cli"), dist = join(process.cwd(), "dist"), home = (mkdirSync(dist, { recursive: true }), mkdtempSync(join(dist, "owntime-"))), repo = join(home, "repo"); mkdirSync(repo); // AppData is protected
  writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "ws1", name: "repo", path: repo }])); writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ roots: [home], agents: { enabled: true } }));
  const named = hooks.desks; hooks.desks = undefined;
  try {
    const say = async (prompt: string, thread?: string) => { const s = chat.send(log, { ws: "ws1", agent: "claude-code", prompt, ...(thread ? { thread } : {}) } as any), t = chat.kit.threads.get(s.id)!; for (let i = 0; i < 400 && (t.running || t.turnList.at(-1)!.state === "running"); i++) await Bun.sleep(25); return { t, told: readFileSync(asked, "utf8") }; };
    const first = await say("fix the map"); expect(first.told).toContain("[It is "); expect(first.told).not.toContain("nobody had written here");
    for (const x of first.t.turnList) { x.startedAt -= 72 * 3600_000; x.endedAt -= 72 * 3600_000; }
    const back = await say("go on", first.t.id); expect(back.told).toContain("nobody had written here for 3 days"); expect(back.told).not.toContain("You remember all");
  } finally { hooks.desks = named; found.mockRestore(); rmSync(home, { recursive: true, force: true }); }
}, 30_000);
