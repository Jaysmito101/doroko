import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const tmp = mkdtempSync(join(process.cwd(), "dist", "cardtrees-")), was = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
process.env.XDG_CONFIG_HOME = process.env.LOCALAPPDATA = tmp;
const trees = await import("./cardtrees.ts"), { snapshot } = await import("./carry.ts"), { configDir } = await import("./paths.ts"), lock = await import("./agentlock.ts");
const A = "a".repeat(16), B = "b".repeat(16);
let n = 0, root = "", w: any;
const git = (at: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const put = (at: string, f: string, s: string) => writeFileSync(join(at, f), s), get = (at: string, f: string) => readFileSync(join(at, f), "utf8").replaceAll("\r\n", "\n");
const lines = (x: Record<number, string> = {}) => Array.from({ length: 20 }, (_, i) => x[i] ?? "line " + i).join("\n") + "\n";
const ended = async (key: string, path: string) => { const { tree } = await snapshot(path); await trees.left(w.id, key, tree); return tree; };
const copies = () => git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)!.length - 1;
beforeEach(() => {
  root = join(tmp, "repo" + ++n); mkdirSync(root); git(root, "init", "-q");
  put(root, "a.txt", lines()); put(root, "gone.txt", "x\n"); put(root, ".gitignore", "node_modules\n"); git(root, "add", "."); git(root, "commit", "-qm", "one");
  w = { id: "ws" + n, name: "repo", path: root };
  mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([w])); writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ roots: [tmp], agents: { enabled: true, remoteMessages: true } }));
});
afterAll(() => { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; rmSync(tmp, { recursive: true, force: true }); });

test("two cards work side by side, each on what the person had, and are merged in and deleted", async () => {
  put(root, "a.txt", lines({ 0: "mine, not committed" })); put(root, "new.txt", "mine\n");
  const a = (await trees.prepare(w, A))!, b = (await trees.prepare(w, B))!;
  expect([get(a.path, "a.txt"), get(a.path, "new.txt"), git(a.path, "status", "--porcelain")]).toEqual([lines({ 0: "mine, not committed" }), "mine\n", ""]);
  put(a.path, "a.txt", lines({ 0: "mine, not committed", 10: "from A" })); put(a.path, "made.txt", "A\n"); rmSync(join(a.path, "gone.txt"));
  put(b.path, "a.txt", lines({ 0: "mine, not committed", 19: "from B" }));
  expect(get(root, "a.txt")).not.toContain("from");
  const [ta, tb] = [await ended(A, a.path), await ended(B, b.path)];
  put(root, "a.txt", lines({ 0: "mine, changed since" }));
  expect(await trees.land(w, A, ta)).toEqual({ files: 3, conflicts: [] });
  expect([existsSync(a.path), existsSync(b.path), copies()]).toEqual([false, true, 1]);
  expect(await trees.land(w, B, tb)).toEqual({ files: 1, conflicts: [] });
  expect(get(root, "a.txt")).toBe(lines({ 0: "mine, changed since", 10: "from A", 19: "from B" }));
  expect([get(root, "made.txt"), get(root, "new.txt"), existsSync(join(root, "gone.txt")), copies()]).toEqual(["A\n", "mine\n", false, 0]);
  expect(git(root, "log", "--all", "--oneline").trim().split("\n").length).toBe(1);
});

test("a clash touches nothing; the next worker finds both, and then it fits", async () => {
  const a = (await trees.prepare(w, A))!;
  put(a.path, "a.txt", lines({ 5: "from A" })); put(a.path, "made.txt", "A\n");
  const t = await ended(A, a.path);
  put(root, "a.txt", lines({ 5: "from the person" }));
  expect(await trees.land(w, A, t)).toEqual({ files: 0, conflicts: ["a.txt"] });
  expect([get(root, "a.txt"), existsSync(join(root, "made.txt")), existsSync(a.path)]).toEqual([lines({ 5: "from the person" }), false, true]);
  const again = (await trees.prepare(w, A))!;
  expect(again.clash).toEqual(["a.txt"]); expect(get(again.path, "a.txt")).toMatch(/<<<<<<<[^]*from the person[^]*from A[^]*>>>>>>>/); expect(get(again.path, "made.txt")).toBe("A\n");
  put(again.path, "a.txt", lines({ 5: "both" }));
  expect(await trees.land(w, A, await ended(A, again.path))).toEqual({ files: 2, conflicts: [] });
  expect([get(root, "a.txt"), get(root, "made.txt"), copies()]).toEqual([lines({ 5: "both" }), "A\n", 0]);
});

test("a link in the copy is removed, never what it points to; leftovers of a worker are kept as a patch", async () => {
  const a = (await trees.prepare(w, A))!, real = join(tmp, "packages" + n);
  mkdirSync(real); put(real, "keep.txt", "keep\n"); symlinkSync(real, join(a.path, "node_modules"), "junction");
  put(a.path, "a.txt", lines({ 3: "approved" })); const t = await ended(A, a.path); put(a.path, "late.txt", "after the revision\n");
  await trees.land(w, A, t);
  expect([existsSync(a.path), get(real, "keep.txt"), existsSync(join(root, "late.txt"))]).toEqual([false, "keep\n", false]);
  expect(readFileSync(join(configDir(), "card-worktrees", w.id, A + ".patch"), "utf8")).toContain("after the revision");
});

test("a copy that is lost or rests for a month comes back; one a worker is in stays", async () => {
  const quiet: any = { info() {}, warn: console.log, error() {} }, later = Date.now() + 40 * 24 * 3600_000;
  const a = (await trees.prepare(w, A))!; put(a.path, "a.txt", lines({ 3: "kept" })); await ended(A, a.path);
  lock.claim("x", "t", trees.lockOf(A), "channel"); await trees.tidy(quiet, later); expect(existsSync(a.path)).toBe(true); lock.release("x");
  await trees.tidy(quiet); expect(existsSync(a.path)).toBe(true);
  await trees.tidy(quiet, later); expect([existsSync(a.path), copies()]).toEqual([false, 0]);
  git(root, "gc", "-q", "--prune=now");
  const b = (await trees.prepare(w, A))!; expect([get(b.path, "a.txt"), b.tree]).toEqual([lines({ 3: "kept" }), a.tree]);
  await trees.drop(w, A); expect([existsSync(b.path), copies(), git(root, "for-each-ref", "refs/doroko")]).toEqual([false, 0, ""]);
});

test("without Git there is no copy, worktrees of others stay, and names cannot lead elsewhere", async () => {
  const plain = join(tmp, "plain" + n); mkdirSync(plain); expect(await trees.prepare({ id: "p", name: "p", path: plain } as any, A)).toBeUndefined();
  const theirs = join(tmp, "theirs" + n); git(root, "worktree", "add", "-q", "--detach", theirs);
  await trees.prepare(w, A); await trees.drop(w, A); expect([existsSync(theirs), copies()]).toEqual([true, 1]);
  expect(trees.prepare(w, "../../x")).rejects.toThrow("invalid copy"); expect(trees.prepare({ ...w, id: ".." }, A)).rejects.toThrow("invalid copy");
});

test("a copy is a place Doroko's tools may use, the folder around it is not", async () => {
  const { inDeny } = await import("./policy.ts"), a = (await trees.prepare(w, A))!, home = join(configDir(), "card-worktrees");
  expect([join(a.path, "a.txt"), home, join(home, w.id), join(home, w.id, A + ".json"), join(home, w.id, A, "..", "..", "..", "config.json")].map(inDeny)).toEqual([false, true, true, true, true]);
});

test("a card from worker to Done: its revision reaches the workspace and the copy goes; a clash comes back to its agent", async () => {
  const chat = await import("./agentchat.ts"), H = await import("./handoff.ts"), { channelFlow, copyKey } = await import("./channelflow.ts"), { saveConfig } = await import("./config.ts"), { nextStep } = await import("../shared/channelflow.ts"), P = await import("./persona.ts");
  const quiet: any = { info() {}, warn() {}, error() {} }, DEV = "abcdefgh12345678", jobs: any[] = [];
  saveConfig({ deviceId: DEV }); P.setSettings({ enabled: true, updatedAt: Date.now() });
  const ann = P.create({ name: "Annika", voice: "calm", work: ["maps"], field: "maps" }, "you"), me = { id: ann.id, name: ann.name };
  const { hooks } = await import("./chatstate.ts"), peers = await import("./peerruntime.ts"); hooks.desks = await import("./desks.ts") as any; P.setHome(ann.id, "elsewhere");
  const asked: string[] = [], link = spyOn(peers, "node").mockReturnValue({ connect: async () => ({ call: async (op: any) => { if (op.q === "call") { asked.push(op.prompt); return { job: "1".repeat(16) }; } return { state: "done", blocks: [{ k: "text", text: "(no reply)" }] }; } }) } as any);
  const send = spyOn(chat, "send").mockImplementation(((_: any, a: any) => { if (a.workspaceJob) jobs.push(a); chat.kit.threads.set("f".repeat(16), { id: "f".repeat(16), ws: w.id, title: "worker", rev: 0, running: true, turnList: [] } as any); return { id: "f".repeat(16) }; }) as any);
  const until = async (f: () => unknown) => { for (let i = 0; i < 400 && !f(); i++) { H.lookAtWork(quiet); await Bun.sleep(25); } expect(f()).toBeTruthy(); };
  try {
    const t = chat.kit.threads.get(chat.createChannel(quiet, { name: "trees", agents: [ann.id], workspaces: [{ name: "repo", device: "Desk", dev: DEV, ws: w.id }], rules: { reviews: 0, owner: true, reviewers: [] } }).id)! as any;
    const work = async (card: string, edit: (at: string) => void) => {
      const before = jobs.length; await channelFlow(quiet, t, { action: "start", ...(t.board?.some((c: any) => c.id === card) ? { card } : { title: "Card " + card }), text: "Do it" } as any, me, { agent: "codex" } as any); await until(() => jobs.length > before);
      const a = jobs.at(-1), at = a.workspaceJob.tree; expect(at).toContain(copyKey(t.id, card)); expect(a.prompt).toContain("your own copy of the project"); edit(at);
      await a.workspaceJob.finish({ id: "f".repeat(16) }, { state: "done", blocks: [{ k: "text", text: "Tested." }] }); lock.release(a.workspaceJob.id);
      const c = t.board.find((x: any) => x.id === card), had = c.flow.revisions?.length ?? 0; await until(() => (c.flow.revisions?.length ?? 0) > had && !c.flow.active); return c;
    };
    await work("1", (at) => put(at, "a.txt", lines({ 2: "one" }))); await work("2", (at) => put(at, "a.txt", lines({ 2: "two" })));
    const one = () => t.board.find((c: any) => c.id === "1"), two = () => t.board.find((c: any) => c.id === "2");
    expect([one().flow.revisions[0].files, two().flow.revisions[0].files, get(root, "a.txt")]).toEqual([["a.txt"], ["a.txt"], lines()]);
    chat.setCard(t, { id: "1", state: "done" }, { id: "you", name: "You" }); expect(nextStep(one(), t.channelRules)?.kind).toBe("land");
    await until(() => one().flow.landed === 1); expect([get(root, "a.txt"), one().flow.copy, nextStep(one(), t.channelRules), copies()]).toEqual([lines({ 2: "one" }), undefined, undefined, 1]);
    chat.setCard(t, { id: "2", state: "done" }, { id: "you", name: "You" }); await until(() => two().flow.clash);
    expect([two().state, two().flow.clash, get(root, "a.txt"), nextStep(two(), t.channelRules)?.who[0]?.id]).toEqual(["doing", { no: 1, files: ["a.txt"] }, lines({ 2: "one" }), ann.id]);
    await until(() => asked.some((x) => x.includes("no longer fit repo")));
    await work("2", (at) => { expect(get(at, "a.txt")).toContain("<<<<<<<"); put(at, "a.txt", lines({ 2: "one and two" })); }); expect(jobs.at(-1).prompt).toContain("conflict markers");
    chat.setCard(t, { id: "2", state: "done" }, { id: "you", name: "You" }); await until(() => two().flow.landed === 2); expect([get(root, "a.txt"), copies()]).toEqual([lines({ 2: "one and two" }), 0]);
    await work("3", (at) => put(at, "three.txt", "3\n")); expect(copies()).toBe(1); chat.setCard(t, { id: "3", remove: true } as any, { id: "you", name: "You" });
    for (let i = 0; i < 200 && copies(); i++) await Bun.sleep(25); expect([copies(), existsSync(join(root, "three.txt"))]).toEqual([0, false]);
    chat.del(quiet, t.id);
  } finally { await Bun.sleep(900); send.mockRestore(); link.mockRestore(); }
}, 60_000);
