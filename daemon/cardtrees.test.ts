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
const ended = async (key: string, path: string) => { const { tree } = await snapshot(path); return trees.left(w.id, key, tree); };
const copies = () => git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)!.length - 1;
beforeEach(() => {
  root = join(tmp, "repo" + ++n); mkdirSync(root); git(root, "init", "-q");
  put(root, "a.txt", lines()); put(root, "gone.txt", "x\n"); put(root, ".gitignore", "node_modules\n"); git(root, "add", "."); git(root, "commit", "-qm", "one");
  w = { id: "ws" + n, name: "repo", path: root };
  mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([w])); writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ roots: [tmp], agents: { enabled: true, remoteMessages: true } }));
});
afterAll(() => { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; rmSync(tmp, { recursive: true, force: true }); });

const branches = () => git(root, "branch", "--format=%(refname:short)").trim().split("\n").sort(), main = () => git(root, "branch", "--show-current").trim();

test("two cards work side by side on branches of their own, are merged as commits and deleted", async () => {
  put(root, "mine.txt", "not committed\n");
  const a = (await trees.prepare(w, A, "#1 Page the board"))!, b = (await trees.prepare(w, B, "#2 Größe!"))!;
  expect([a.branch, b.branch, a.dirty, existsSync(join(a.path, "mine.txt")), git(a.path, "status", "--porcelain")]).toEqual(["card/1-page-the-board", "card/2-gro-e", 1, false, ""]);
  put(a.path, "a.txt", lines({ 10: "from A" })); put(a.path, "made.txt", "A\n"); rmSync(join(a.path, "gone.txt")); put(b.path, "a.txt", lines({ 19: "from B" }));
  const [ca, cb] = [await ended(A, a.path), await ended(B, b.path)];
  expect([git(a.path, "status", "--porcelain"), git(root, "log", "-1", "--format=%s", a.branch).trim(), get(root, "a.txt")]).toEqual(["", "#1 Page the board", lines()]);
  expect(await trees.land(w, A, { commit: ca, name: "x" })).toMatchObject({ files: 3, conflicts: [], into: main(), commit: git(root, "rev-parse", "HEAD").slice(0, 9) });
  expect([existsSync(a.path), existsSync(b.path), branches()]).toEqual([false, true, ["card/2-gro-e", main()].sort()]);
  expect(await trees.land(w, B, { commit: cb, name: "x" })).toMatchObject({ files: 1, conflicts: [] });
  expect([get(root, "a.txt"), get(root, "made.txt"), get(root, "mine.txt"), existsSync(join(root, "gone.txt"))]).toEqual([lines({ 10: "from A", 19: "from B" }), "A\n", "not committed\n", false]);
  expect([copies(), branches(), git(root, "status", "--porcelain").trim(), git(root, "log", "--first-parent", "--format=%s").trim().split("\n")]).toEqual([0, [main()], "?? mine.txt", ["Merge card #2 Größe!", "Merge card #1 Page the board", "one"]]);
});

test("changes of the person in the way, or another branch, stop the merge and nothing is touched", async () => {
  const a = (await trees.prepare(w, A, "#1 x"))!, home = main(); put(a.path, "a.txt", lines({ 10: "from A" })); const c = await ended(A, a.path), head = git(root, "rev-parse", "HEAD");
  put(root, "a.txt", lines({ 0: "mine" }));
  await expect(trees.land(w, A, { commit: c, name: "x" })).rejects.toThrow("not committed in a.txt"); expect([get(root, "a.txt"), git(root, "rev-parse", "HEAD"), existsSync(a.path)]).toEqual([lines({ 0: "mine" }), head, true]);
  git(root, "checkout", "-q", "--", "a.txt"); git(root, "checkout", "-qb", "other"); await expect(trees.land(w, A, { commit: c, name: "x" })).rejects.toThrow(`belongs to ${home}`);
  git(root, "checkout", "-q", home); expect(await trees.land(w, A, { commit: c, name: "x" })).toMatchObject({ files: 1 }); expect(get(root, "a.txt")).toBe(lines({ 10: "from A" }));
});

test("a clash touches nothing; the next worker finds both, and then it fits", async () => {
  const a = (await trees.prepare(w, A, "#1 x"))!;
  put(a.path, "a.txt", lines({ 5: "from A" })); put(a.path, "made.txt", "A\n");
  const c = await ended(A, a.path);
  put(root, "a.txt", lines({ 5: "from the person" })); git(root, "commit", "-qam", "two");
  expect(await trees.land(w, A, { commit: c, name: "x" })).toEqual({ files: 0, conflicts: ["a.txt"] });
  expect([get(root, "a.txt"), existsSync(join(root, "made.txt")), existsSync(a.path)]).toEqual([lines({ 5: "from the person" }), false, true]);
  const again = (await trees.prepare(w, A, "#1 x"))!;
  expect([again.clash, again.head]).toEqual([["a.txt"], git(root, "rev-parse", "HEAD").trim()]); expect(get(again.path, "a.txt")).toMatch(/<<<<<<<[^]*from A[^]*from the person[^]*>>>>>>>/); expect(get(again.path, "made.txt")).toBe("A\n");
  put(again.path, "a.txt", lines({ 5: "both" }));
  expect(await trees.land(w, A, { commit: await ended(A, again.path), name: "x" })).toMatchObject({ files: 2, conflicts: [] });
  expect([get(root, "a.txt"), get(root, "made.txt"), copies(), branches()]).toEqual([lines({ 5: "both" }), "A\n", 0, [main()]]);
});

test("a link in the copy is removed, never what it points to; what came after the approved revision stays on its branch", async () => {
  const a = (await trees.prepare(w, A, "#1 x"))!, real = join(tmp, "packages" + n);
  mkdirSync(real); put(real, "keep.txt", "keep\n"); symlinkSync(real, join(a.path, "node_modules"), "junction");
  git(a.path, "checkout", "-qb", "astray"); put(a.path, "a.txt", lines({ 3: "approved" })); const c = await ended(A, a.path); put(a.path, "late.txt", "after the revision\n");
  expect(await trees.land(w, A, { commit: c, name: "x" })).toMatchObject({ files: 1, kept: "card/1-x" });
  expect([existsSync(a.path), get(real, "keep.txt"), existsSync(join(root, "late.txt")), git(root, "show", "card/1-x:late.txt").trim()]).toEqual([false, "keep\n", false, "after the revision"]);
});

test("a copy that is lost or rests for a month comes back; a deleted card leaves its unmerged work on its branch", async () => {
  const quiet: any = { info() {}, warn: console.log, error() {} }, later = Date.now() + 40 * 24 * 3600_000;
  const a = (await trees.prepare(w, A, "#1 x"))!; put(a.path, "a.txt", lines({ 3: "kept" })); await ended(A, a.path);
  lock.claim("x", "t", trees.lockOf(A), "channel"); await trees.tidy(quiet, later); expect(existsSync(a.path)).toBe(true); lock.release("x");
  await trees.tidy(quiet); expect(existsSync(a.path)).toBe(true);
  await trees.tidy(quiet, later); expect([existsSync(a.path), copies()]).toEqual([false, 0]);
  const b = (await trees.prepare(w, A, "#1 x"))!; expect([get(b.path, "a.txt"), b.tree]).toEqual([lines({ 3: "kept" }), a.tree]);
  expect(await trees.drop(w, A)).toBe("card/1-x"); expect([existsSync(b.path), copies(), branches()]).toEqual([false, 0, ["card/1-x", main()].sort()]);
  expect((await trees.prepare(w, B, "#1 x"))!.branch).toBe("card/1-x-bbbb"); expect(await trees.drop(w, B)).toBeUndefined(); expect(branches()).toHaveLength(2);
});

test("copies of 0.5.47 get a branch: what the person had not committed stays out, and nothing of the card is lost", async () => {
  const dir = join(configDir(), "card-worktrees", w.id), head = git(root, "rev-parse", "HEAD").trim(), old = async (key: string, dirty: boolean) => {
    mkdirSync(dir, { recursive: true }); if (dirty) put(root, "a.txt", lines({ 0: "mine" }));
    const { tree } = await snapshot(root), base = dirty ? git(root, "commit-tree", tree, "-p", head, "-m", "dirty").trim() : head, at = join(dir, key); git(root, "worktree", "add", "-q", "--detach", at, base);
    put(at, "a.txt", lines(dirty ? { 0: "mine", 10: "a" } : { 10: "b" })); put(at, "new-" + key.slice(0, 1) + ".txt", "new\n"); const last = (await snapshot(at)).tree;
    writeFileSync(at + ".json", JSON.stringify({ ws: w.id, at: Date.now(), head, base, tree, last })); return { at, last };
  };
  const a = await old(A, true), b = await old(B, false); git(root, "checkout", "-q", "--", "a.txt");
  put(b.at, "new-b.txt", "newer\n"); const again = (await trees.prepare(w, B, "#2 y"))!; expect([again.branch, get(again.path, "new-b.txt"), get(again.path, "a.txt"), git(again.path, "status", "--porcelain"), again.head]).toEqual(["card/2-y", "newer\n", lines({ 10: "b" }), "", head]);
  expect(await trees.land(w, A, { tree: a.last, name: "#1 x" })).toMatchObject({ files: 2, conflicts: [] }); expect([get(root, "a.txt"), get(root, "a.txt").includes("mine"), existsSync(a.at)]).toEqual([lines({ 10: "a" }), false, false]);
  expect(git(root, "show", "--stat", "--format=%s", "HEAD^2")).toContain("#1 x");
});

test("without Git there is no copy, worktrees of others stay, and names cannot lead elsewhere", async () => {
  const plain = join(tmp, "plain" + n); mkdirSync(plain); expect(await trees.prepare({ id: "p", name: "p", path: plain } as any, A, "x")).toBeUndefined();
  const theirs = join(tmp, "theirs" + n); git(root, "worktree", "add", "-q", "--detach", theirs);
  await trees.prepare(w, A, "x"); await trees.drop(w, A); expect([existsSync(theirs), copies()]).toEqual([true, 1]);
  await expect(trees.prepare(w, "../../x", "x")).rejects.toThrow("invalid copy"); await expect(trees.prepare({ ...w, id: ".." }, A, "x")).rejects.toThrow("invalid copy");
});

test("a copy is a place Doroko's tools may use, the folder around it is not", async () => {
  const { inDeny } = await import("./policy.ts"), a = (await trees.prepare(w, A, "x"))!, home = join(configDir(), "card-worktrees");
  expect([join(a.path, "a.txt"), home, join(home, w.id), join(home, w.id, A + ".json"), join(home, w.id, A, "..", "..", "..", "config.json")].map(inDeny)).toEqual([false, true, true, true, true]);
});

test("a card from worker to Done: the coordinator is called to merge it, once; a clash comes back to its agent", async () => {
  const chat = await import("./agentchat.ts"), H = await import("./handoff.ts"), { channelFlow, copyKey } = await import("./channelflow.ts"), { saveConfig } = await import("./config.ts"), { nextStep } = await import("../shared/channelflow.ts"), P = await import("./persona.ts");
  const quiet: any = { info() {}, warn() {}, error() {} }, DEV = "abcdefgh12345678", jobs: any[] = [];
  saveConfig({ deviceId: DEV }); P.setSettings({ enabled: true, updatedAt: Date.now() });
  const ann = P.create({ name: "Annika", voice: "calm", work: ["maps"], field: "maps" }, "you"), me = { id: ann.id, name: ann.name };
  const { hooks } = await import("./chatstate.ts"), peers = await import("./peerruntime.ts"); hooks.desks = await import("./desks.ts") as any; P.setHome(ann.id, "elsewhere");
  const lead = P.create({ name: "Merle", voice: "calm", work: ["maps"], field: "maps" }, "you"); P.setHome(lead.id, "elsewhere");
  const asked: { to: string; prompt: string }[] = [], link = spyOn(peers, "node").mockReturnValue({ connect: async () => ({ call: async (op: any) => { if (op.q === "call") { asked.push({ to: op.persona, prompt: op.prompt }); return { job: "1".repeat(16) }; } return { state: "done", blocks: [{ k: "text", text: "(no reply)" }] }; } }) } as any);
  const send = spyOn(chat, "send").mockImplementation(((_: any, a: any) => { if (a.workspaceJob) jobs.push(a); chat.kit.threads.set("f".repeat(16), { id: "f".repeat(16), ws: w.id, title: "worker", rev: 0, running: true, turnList: [] } as any); return { id: "f".repeat(16) }; }) as any);
  const until = async (f: () => unknown) => { for (let i = 0; i < 400 && !f(); i++) { H.lookAtWork(quiet); await Bun.sleep(25); } expect(f()).toBeTruthy(); };
  try {
    const t = chat.kit.threads.get(chat.createChannel(quiet, { name: "trees", agents: [ann.id, lead.id], lead: lead.id, workspaces: [{ name: "repo", device: "Desk", dev: DEV, ws: w.id }], rules: { reviews: 0, owner: true, reviewers: [] } }).id)! as any;
    const work = async (card: string, edit: (at: string) => void) => {
      const before = jobs.length; await channelFlow(quiet, t, { action: "start", ...(t.board?.some((c: any) => c.id === card) ? { card } : { title: "Card " + card }), text: "Do it" } as any, me, { agent: "codex" } as any); await until(() => jobs.length > before);
      const a = jobs.at(-1), at = a.workspaceJob.tree; expect(at).toContain(copyKey(t.id, card)); expect(a.prompt).toContain("your own copy of the project"); edit(at);
      await a.workspaceJob.finish({ id: "f".repeat(16) }, { state: "done", blocks: [{ k: "text", text: "Tested." }] }); lock.release(a.workspaceJob.id);
      const c = t.board.find((x: any) => x.id === card), had = c.flow.revisions?.length ?? 0; await until(() => (c.flow.revisions?.length ?? 0) > had && !c.flow.active); return c;
    };
    await work("1", (at) => put(at, "a.txt", lines({ 2: "one" }))); await work("2", (at) => put(at, "a.txt", lines({ 2: "two" })));
    const card = (no: string) => t.board.find((c: any) => c.id === no), next = (no: string) => nextStep(card(no), t.channelRules), you = { id: "you", name: "You" }, merge = (no: string, by: any) => channelFlow(quiet, t, { action: "merge", card: no }, by) as any;
    expect([card("1").flow.revisions[0].files, card("2").flow.revisions[0].files, card("1").flow.revisions[0].branch, get(root, "a.txt")]).toEqual([["a.txt"], ["a.txt"], "card/1-card-1", lines()]);
    await expect(merge("1", { id: lead.id, name: lead.name })).rejects.toThrow("Only a card that is done");
    chat.setCard(t, { id: "1", state: "done" }, you); await until(() => asked.some((x) => x.to === lead.id && x.prompt.includes("work.merge") && x.prompt.includes("card/1-card-1")));
    expect(next("1")).toEqual({ kind: "merge", who: [{ id: lead.id, name: "Merle" }], text: "Merle merges it" }); await expect(merge("1", me)).rejects.toThrow("Merle merges here");
    H.lookAtWork(quiet); await Bun.sleep(50); expect(asked.filter((x) => x.prompt.includes("work.merge"))).toHaveLength(1); // once
    put(root, "a.txt", lines({ 0: "mine" })); await expect(merge("1", { id: lead.id, name: lead.name })).rejects.toThrow("commit or stash"); expect(next("1")!.text).toContain("Not merged: "); git(root, "checkout", "-q", "--", "a.txt");
    expect(await merge("1", { id: lead.id, name: lead.name })).toMatchObject({ state: "merged", files: 1 }); expect([get(root, "a.txt"), card("1").flow.copy, next("1"), copies()]).toEqual([lines({ 2: "one" }), undefined, undefined, 1]);
    chat.setCard(t, { id: "2", state: "done" }, you); expect((await merge("2", you)).card.flow.clash).toEqual({ no: 1, files: ["a.txt"] });
    expect([card("2").state, get(root, "a.txt"), next("2")!.who[0]!.id]).toEqual(["doing", lines({ 2: "one" }), ann.id]); await until(() => asked.some((x) => x.to === ann.id && x.prompt.includes("no longer fits repo")));
    await work("2", (at) => { expect(get(at, "a.txt")).toContain("<<<<<<<"); put(at, "a.txt", lines({ 2: "one and two" })); }); expect(jobs.at(-1).prompt).toContain("conflict markers");
    chat.setCard(t, { id: "2", state: "done" }, you); expect(await merge("2", you)).toMatchObject({ card: { flow: { landed: 2 } } }); expect([get(root, "a.txt"), copies(), branches()]).toEqual([lines({ 2: "one and two" }), 0, [main()]]);
    await work("3", (at) => put(at, "three.txt", "3\n")); expect(copies()).toBe(1); chat.setCard(t, { id: "3", remove: true } as any, you);
    for (let i = 0; i < 200 && copies(); i++) await Bun.sleep(25); expect([copies(), existsSync(join(root, "three.txt")), branches()]).toEqual([0, false, ["card/3-card-3", main()].sort()]);
    chat.del(quiet, t.id);
  } finally { await Bun.sleep(900); send.mockRestore(); link.mockRestore(); }
}, 60_000);
