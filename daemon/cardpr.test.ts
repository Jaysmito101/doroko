import { afterAll, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(process.cwd(), "dist", "cardpr-")), was = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
process.env.XDG_CONFIG_HOME = process.env.LOCALAPPDATA = tmp;
const pr = await import("./cardpr.ts"), trees = await import("./cardtrees.ts"), { snapshot } = await import("./carry.ts"), { configDir } = await import("./paths.ts"), lock = await import("./agentlock.ts");
const quiet: any = { info() {}, warn() {}, error() {} }, real = { ...pr.gh };
afterAll(() => { Object.assign(pr.gh, real); for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; rmSync(tmp, { recursive: true, force: true }); });
const git = (at: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const put = (at: string, f: string, s: string) => writeFileSync(join(at, f), s), lines = (x: Record<number, string> = {}) => Array.from({ length: 20 }, (_, i) => x[i] ?? "line " + i).join("\n") + "\n";

/** A project with a GitHub of its own: a bare repository, and a `gh` that keeps its pull requests. */
let n = 0;
function project() {
  const root = join(tmp, "repo" + ++n), bare = join(tmp, "hub" + n + ".git"), pulls: any[] = [], hub = { root, bare, pulls, push: true, signedIn: true, asked: [] as string[][] };
  mkdirSync(root); git(root, "init", "-q", "-b", "main"); put(root, "a.txt", lines()); git(root, "add", "."); git(root, "commit", "-qm", "one"); git(tmp, "clone", "-q", "--bare", root, bare);
  git(root, "remote", "add", "origin", "git@github.com:Ann/Maps.git");
  const w = { id: "pw" + n, name: "maps", path: root } as any;
  mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([w])); writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ roots: [tmp], agents: { enabled: true, remoteMessages: true } }));
  pr.gh.bin = () => "gh"; pr.gh.plain = ["-c", "protocol.file.allow=always"]; pr.gh.git = () => pr.gh.plain; pr.gh.url = (slug) => { expect(slug).toBe("Ann/Maps"); return bare; };
  pr.gh.run = async (_bin, args, input) => {
    hub.asked.push(args); const path = args.at(-1)!, ok = (x: unknown) => ({ code: 0, out: JSON.stringify(x), err: "" });
    if (!hub.signedIn) return { code: 4, out: "", err: "To get started with GitHub CLI, please run:  gh auth login" };
    if (path === "repos/Ann/Maps") return ok({ default_branch: "main", permissions: { push: hub.push } });
    if (!input) { const q = new URLSearchParams(path.split("?")[1]); return ok(pulls.filter((p) => p.state === "open" && "Ann:" + p.head === q.get("head") && p.base === q.get("base"))); }
    const a = JSON.parse(input), number = pulls.length + 5; pulls.push({ ...a, number, state: "open", html_url: `https://github.com/Ann/Maps/pull/${number}` }); return ok(pulls.at(-1));
  };
  return { ...hub, hub, w };
}
const A = "a".repeat(16), ended = async (w: any, key: string, path: string) => trees.left(w.id, key, (await snapshot(path)).tree);

test("whether a workspace can have pull requests, and what is missing", async () => {
  const { w, root, hub } = project();
  const why = async () => (await pr.ready(w)).pr.why, ok = { ok: true, to: "Ann/Maps" };
  expect(await pr.ready(w)).toEqual({ branch: { ok: true }, push: { ok: true, to: "origin" }, pr: ok });
  hub.push = false; expect(await why()).toContain("may not push to Ann/Maps"); hub.signedIn = false; expect(await why()).toContain("gh auth login");
  pr.gh.bin = () => null; expect(await why()).toContain("not installed");
  git(root, "remote", "set-url", "origin", "https://git.example.org/ann/maps.git"); pr.gh.bin = () => "gh"; expect(await why()).toContain("no GitHub remote");
  git(root, "remote", "add", "pub", "https://github.com/Ann/Maps"); hub.push = hub.signedIn = true; expect((await pr.ready(w)).pr).toEqual(ok);
  writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ roots: [tmp], owner: { gitNetwork: false }, gitNetwork: false })); expect(await why()).toContain("switched off"); expect((await pr.ready(w)).push.ok).toBe(false);
  put(root, ".gitmodules", ""); expect((await pr.ready(w)).branch.why).toContain("submodules");
});

test("what goes to GitHub notifies nobody, closes nothing and has no folders of the device", () => {
  const at = join(homedir(), "maps"), z = "\u200b";
  expect(pr.forGitHub(`Thanks @Aqua, fixes #12 in ${join(at, "a.ts")} and ${join(homedir(), "x")}\nCo-Authored-By: Somebody <a@b.c>\n\`@media #1\`\n\`\`\`\n@import\n\`\`\``, at).replaceAll("\\", "/")).toBe(`Thanks @${z}Aqua, fixes #${z}12 in ./a.ts and ~/x\n\`@media #1\`\n\`\`\`\n@import\n\`\`\``);
});

test("agents are not named on GitHub", () => {
  expect(pr.unnamed("Aqua asked Zib-Farrow, and @The Emperor agreed (Aqua's idea). Aquarium and `Aqua` stay.", ["Aqua", "Zib Farrow", "The Emperor"])).toBe("an agent asked an agent, and an agent agreed (an agent's idea). Aquarium and `Aqua` stay.");
  expect(pr.unnamed("a+b", [])).toBe("a+b");
});

test("the approved commit goes to GitHub, nothing changes here, and more work goes into the same pull request", async () => {
  const { w, root, bare, pulls } = project(), head = git(root, "rev-parse", "HEAD"), rev = (commit: string) => ({ commit, name: "#1 x", title: "Page the board", text: "Done. Tested." });
  let a = (await trees.prepare(w, A, "#1 Page the board"))!; put(a.path, "a.txt", lines({ 3: "A" })); const one = await ended(w, A, a.path);
  put(a.path, "late.txt", "not approved\n"); put(root, "a.txt", lines({ 3: "mine" }));
  expect(await trees.propose(w, A, rev(one))).toMatchObject({ files: 1, conflicts: [], into: "main", pr: { number: 5, url: "https://github.com/Ann/Maps/pull/5" } });
  expect([git(bare, "rev-parse", a.branch), git(bare, "rev-parse", "main"), git(root, "rev-parse", "HEAD"), existsSync(a.path), readFileSync(join(root, "a.txt"), "utf8")]).toEqual([one, head, head, false, lines({ 3: "mine" })]);
  expect(pulls).toMatchObject([{ title: "Page the board", body: `${pr.AUTOMATED}\n\nDone. Tested.`, head: "card/1-page-the-board", base: "main" }]);
  await trees.tidy(quiet); expect(git(root, "show", "card/1-page-the-board:late.txt")).toBe("not approved");
  a = (await trees.prepare(w, A, "#1 Page the board"))!; expect(readFileSync(join(a.path, "a.txt"), "utf8").replaceAll("\r\n", "\n")).toBe(lines({ 3: "A" }));
  put(a.path, "a.txt", lines({ 3: "A", 4: "more" })); const two = await ended(w, A, a.path);
  expect(await trees.propose(w, A, rev(two))).toMatchObject({ pr: { number: 5, had: true } }); expect([pulls.length, git(bare, "rev-parse", a.branch)]).toEqual([1, two]);
  // merged on GitHub and pulled: the branch goes
  git(root, "checkout", "-q", "--", "a.txt"); await trees.tidy(quiet); expect(git(root, "branch", "--list", "card/*")).toContain("card/1"); git(root, "merge", "-q", "--ff-only", two); await trees.tidy(quiet); expect(git(root, "branch", "--list", "card/*")).toBe("");
});

test("commits that are not on GitHub are never published along, and newer changes there come back to the worker", async () => {
  const { w, root, bare, pulls } = project();
  put(root, "private.txt", "x\n"); git(root, "add", "."); git(root, "commit", "-qm", "not pushed");
  const a = (await trees.prepare(w, A, "#1 x"))!; put(a.path, "a.txt", lines({ 3: "A" })); const one = await ended(w, A, a.path), rev = { commit: one, name: "#1 x", title: "x", text: "x" };
  await expect(trees.propose(w, A, rev)).rejects.toThrow("main has 1 commit that is not on GitHub"); expect([pulls.length, git(bare, "branch", "--list", "card/*"), existsSync(a.path)]).toEqual([0, "", true]);
  git(root, "push", "-q", bare, "main"); const other = join(tmp, "other" + n); git(tmp, "clone", "-q", bare, other); put(other, "a.txt", lines({ 3: "theirs" })); git(other, "commit", "-qam", "two"); git(other, "push", "-q", "origin", "main");
  expect(await trees.propose(w, A, rev)).toEqual({ files: 0, conflicts: ["a.txt"] }); expect(pulls).toHaveLength(0);
  const again = (await trees.prepare(w, A, "#1 x"))!; expect(again.clash).toEqual(["a.txt"]); expect(readFileSync(join(again.path, "a.txt"), "utf8")).toMatch(/<<<<<<<[^]*theirs[^]*>>>>>>>/);
  put(again.path, "a.txt", lines({ 3: "both" })); expect(await trees.propose(w, A, { ...rev, commit: await ended(w, A, again.path) })).toMatchObject({ files: 1, conflicts: [], pr: { number: 5 } });
});

test("a branch that is left stays as it is, pushed only when asked and never with commits nobody published", async () => {
  const { w, root, bare } = project(), head = git(root, "rev-parse", "HEAD"); git(root, "remote", "set-url", "origin", bare); git(root, "fetch", "-q", "origin");
  const a = (await trees.prepare(w, A, "#1 x"))!; put(a.path, "a.txt", lines({ 3: "A" })); const one = await ended(w, A, a.path), rev = { commit: one, name: "#1 x" };
  expect(await trees.leave(w, A, rev)).toMatchObject({ files: 1, conflicts: [], left: { branch: a.branch } }); expect([git(root, "rev-parse", a.branch), git(root, "rev-parse", "main"), existsSync(a.path), git(bare, "branch", "--list", "card/*")]).toEqual([one, head, false, ""]);
  git(root, "merge", "-q", "--ff-only", one); await trees.tidy(quiet, Date.now() + 90 * 24 * 3600_000); expect(git(root, "rev-parse", a.branch)).toBe(one); // merged and old: it is still the person's
  const B = "b".repeat(16), b = (await trees.prepare(w, B, "#2 y"))!; put(b.path, "b.txt", "B\n"); const two = { commit: await ended(w, B, b.path), name: "#2 y" };
  await expect(trees.leave(w, B, two, true)).rejects.toThrow("main has 1 commit that is not on origin"); expect([git(bare, "branch", "--list", "card/*"), existsSync(b.path)]).toEqual(["", true]);
  git(root, "push", "-q", "origin", "main"); expect(await trees.leave(w, B, two, true)).toMatchObject({ left: { branch: b.branch, remote: "origin" } }); expect(git(bare, "rev-parse", b.branch)).toBe(two.commit);
  git(root, "checkout", "-q", b.branch); await expect(trees.prepare(w, B, "#2 y")).rejects.toThrow("switch it to another branch first"); git(root, "checkout", "-q", "main"); expect((await trees.prepare(w, B, "#2 y"))!.branch).toBe(b.branch);
});

test("the choice of each workspace became one of the board", async () => {
  const { finishOnBoard } = await import("../shared/channel.ts"), { flowRules } = await import("../shared/channelflow.ts"), link = (o: object) => ({ dev: "d", ws: "w", device: "D", name: "n", ...o }), rules = { reviews: 1, owner: false, reviewers: [] };
  const all: any = { channelWorkspaces: [link({ pr: true }), link({ direct: true })], channelRules: { ...rules } }, some: any = { channelWorkspaces: [link({ pr: true }), link({})], channelRules: { ...rules } };
  expect([finishOnBoard(all), finishOnBoard(some), finishOnBoard(all)]).toEqual([true, true, false]); expect([all.channelRules.finish, some.channelRules.finish, JSON.stringify([all, some]).includes('"pr":true')]).toEqual(["pr", undefined, false]);
  expect([flowRules({ ...rules, finish: "merge" }), flowRules({ ...rules, finish: "push" }), flowRules({ ...rules, finish: "x" })]).toEqual([rules, { ...rules, finish: "push" }, null]);
});

test("a card with a pull request waits in Review until that is open, is then done and has the link; a failure is said and can be tried again", async () => {
  const { w, root, bare, hub, pulls } = project(), chat = await import("./agentchat.ts"), H = await import("./handoff.ts"), { channelFlow } = await import("./channelflow.ts"), { saveConfig } = await import("./config.ts"), { nextStep } = await import("../shared/channelflow.ts"), P = await import("./persona.ts");
  const DEV = "abcdefgh12345678", jobs: any[] = []; saveConfig({ deviceId: DEV }); P.setSettings({ enabled: true, updatedAt: Date.now() });
  const ann = P.create({ name: "Annika", voice: "calm", work: ["maps"], field: "maps" }, "you"), me = { id: ann.id, name: ann.name }, you = { id: "you", name: "You" };
  const { hooks } = await import("./chatstate.ts"), peers = await import("./peerruntime.ts"); hooks.desks = await import("./desks.ts") as any; P.setHome(ann.id, "elsewhere");
  const asked: string[] = [], link = spyOn(peers, "node").mockReturnValue({ connect: async () => ({ call: async (op: any) => { if (op.q === "call") { asked.push(op.prompt); return { job: "1".repeat(16) }; } return { state: "done", blocks: [{ k: "text", text: "(no reply)" }] }; } }) } as any);
  const F = "e".repeat(16), send = spyOn(chat, "send").mockImplementation(((_: any, a: any) => { if (a.workspaceJob) jobs.push(a); chat.kit.threads.set(F, { id: F, ws: w.id, title: "worker", rev: 0, running: true, turnList: [] } as any); return { id: F }; }) as any);
  const until = async (f: () => unknown) => { for (let i = 0; i < 400 && !f(); i++) { H.lookAtWork(quiet); await Bun.sleep(25); } expect(f()).toBeTruthy(); };
  try {
    const t = chat.kit.threads.get(chat.createChannel(quiet, { name: "pulls", agents: [ann.id], workspaces: [{ name: "maps", device: "Desk", dev: DEV, ws: w.id }], rules: { reviews: 0, owner: true, reviewers: [], finish: "pr" } }).id)! as any;
    const card = () => t.board?.[0], work = async (edit: (at: string) => void) => {
      const before = jobs.length, had = card()?.flow?.revisions?.length ?? 0; await channelFlow(quiet, t, { action: "start", ...(card() ? { card: "1" } : { title: "Page the board" }), text: "Do it" } as any, me, { agent: "codex" } as any); await until(() => jobs.length > before);
      const a = jobs.at(-1); edit(a.workspaceJob.tree); await a.workspaceJob.finish({ id: F }, { state: "done", blocks: [{ k: "text", text: "Tested." }] }); lock.release(a.workspaceJob.id); await until(() => (card().flow.revisions?.length ?? 0) > had && !card().flow.active);
    };
    await work((at) => put(at, "a.txt", lines({ 2: "one" }))); hub.signedIn = false;
    await channelFlow(quiet, t, { action: "review", card: "1", pass: true, text: "Good" } as any, you);
    expect([card().state, nextStep(card(), t.channelRules)]).toEqual(["review", { kind: "merge", who: [], text: "Opening the pull request", by: "pr" }]);
    await until(() => card().flow.merging); expect([card().state, nextStep(card(), t.channelRules)!.text]).toEqual(["review", "No pull request yet: the GitHub CLI is not signed in on this device (gh auth login)"]);
    expect(asked.filter((x) => x.includes("pull request could not be opened"))).toHaveLength(1);
    hub.signedIn = true; expect(await channelFlow(quiet, t, { action: "merge", card: "1" } as any, you)).toMatchObject({ card: { state: "review", flow: { landed: 1, pr: { no: 1, number: 5, url: "https://github.com/Ann/Maps/pull/5" } } } });
    expect([nextStep(card(), t.channelRules)!.text, card().flow.closing, card().log.at(-1).what, readFileSync(join(root, "a.txt"), "utf8")]).toEqual(["Pull request #5 is open", undefined, "opened pull request #5 with revision 1", lines()]);
    // more is asked for on GitHub
    chat.setCard(t, { id: "1", state: "doing" }, you); await work((at) => put(at, "a.txt", lines({ 2: "two" }))); chat.setCard(t, { id: "1", state: "done" }, you); expect(card().state).toBe("review");
    await until(() => card().flow.landed === 2); expect([card().state, card().flow.pr.no, pulls.length, card().log.at(-1).what]).toEqual(["review", 2, 1, "updated pull request #5 with revision 2"]);
    await until(() => asked.some((x) => x.includes("is open: https://github.com/Ann/Maps/pull/5"))); await Bun.sleep(200); const posts = asked.filter((x) => x.includes("is open: https://github.com/Ann/Maps/pull/5")); // the link is posted once, not with each revision
    expect(posts).toHaveLength(1); expect(posts[0]).toContain('beginning with "CHANNEL:"');
    // called off before it is open
    chat.setCard(t, { id: "1", state: "doing" }, you); await work((at) => put(at, "a.txt", lines({ 2: "three" }))); chat.setCard(t, { id: "1", state: "done" }, you); chat.setCard(t, { id: "1", state: "doing" }, you); H.lookAtWork(quiet); await Bun.sleep(100); expect([card().state, card().flow.closing, card().flow.landed]).toEqual(["doing", undefined, 2]);
    // the board now wants only the branch, then a push
    const rules = { reviews: 0, owner: false, reviewers: [] }; chat.setChannel(quiet, { thread: t.id, agents: [], rules: { ...rules, finish: "branch" } });
    const two = git(bare, "rev-parse", "card/1-page-the-board"); chat.setCard(t, { id: "1", state: "done" }, you); await until(() => card().state === "done" && card().flow.landed === 3);
    expect([card().flow.left, nextStep(card(), t.channelRules), git(bare, "rev-parse", "card/1-page-the-board")]).toEqual([{ no: 3, branch: "card/1-page-the-board" }, undefined, two]);
    chat.setChannel(quiet, { thread: t.id, agents: [], rules: { ...rules, finish: "push" } });
    git(root, "remote", "set-url", "origin", bare); git(root, "fetch", "-q", "origin", "main"); chat.setCard(t, { id: "1", state: "doing" }, you); await work((at) => put(at, "a.txt", lines({ 2: "four" }))); chat.setCard(t, { id: "1", state: "done" }, you);
    await until(() => card().state === "done"); expect([card().flow.left, card().log.at(-1).what, git(bare, "rev-parse", "card/1-page-the-board")]).toEqual([{ no: 4, branch: "card/1-page-the-board", remote: "origin" }, "pushed revision 4 to origin", git(root, "rev-parse", "card/1-page-the-board")]);
    chat.del(quiet, t.id);
  } finally { await Bun.sleep(900); send.mockRestore(); link.mockRestore(); }
}, 60_000);
