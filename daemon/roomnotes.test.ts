import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lesson } from "../shared/lessons.ts";
import { sideNote } from "./agentcontext.ts";

const top = realpathSync(mkdtempSync(join(tmpdir(), "doroko-notes-"))), KEYS = ["LOCALAPPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"] as const, saved = KEYS.map((k) => process.env[k]);
for (const k of KEYS) process.env[k] = k === "HOME" || k === "USERPROFILE" ? top : join(top, "config");
const N = await import("./roomnotes.ts"), R = await import("./rooms.ts"), P = await import("./policy.ts"), S = await import("./deskskills.ts");
const home = !P.inDeny(join(top, "x"));
afterAll(() => { KEYS.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); rmSync(top, { recursive: true, force: true }); });
let n = 0; const fresh = () => (++n).toString(16).padStart(6, "0"), dir = (name: string) => { const d = join(top, name); mkdirSync(d); return d; };
const note = (id: string, kind: Lesson["kind"], topic: string, text: string, seen = 1): Lesson => ({ id, kind, topic, text, seen, first: 1, at: 1 });
type Who = { lessons?: Lesson[]; dropped?: string[]; memories: string[]; forgot?: string[] };
/** As personas.learned would. */
const sync = (root: string, p: Who): Who => { const v = N.syncNotes(root, p, fresh); return v ? { ...p, ...(v.lessons ? { lessons: v.lessons } : {}), dropped: [...(p.dropped ?? []), ...(v.gone ?? [])], ...(v.memories ? { memories: v.memories } : {}) } : p; };

const edit = (root: string, path: string, a: string, b: string) => { const t = R.roomText(root, path); expect(t).toContain(a); R.roomWrite(root, path, t.replace(a, () => b)); };
test.if(home)("what an agent had learned moves into its files once, and nothing is lost or doubled", () => {
  const root = dir("move"), had: Who = { lessons: [note("aaaaaa", "fact", "git", "A merge commit has two parents", 3), note("bbbbbb", "taste", "layout", "Prefers compact pages")], memories: ["newer one", "older one"] };
  let p = sync(root, had); expect(p).toBe(had); // ids, counts and all
  const text = R.roomText(root, N.LESSONS);
  expect(text).toContain("## Facts\n- git: A merge commit has two parents (held up 3 times)"); expect(text).toContain("## The person's taste\n- layout: Prefers compact pages");
  expect(R.roomText(root, N.MOMENTS)).toEndWith("- older one\n- newer one\n");
  for (let i = 0; i < 3; i++) p = sync(root, p);
  expect(R.roomText(root, N.LESSONS)).toBe(text); expect(p).toBe(had);
});

test.if(home)("the agent's edits reach its profile, and the person's reach the file", () => {
  const root = dir("both"); let p = sync(root, { lessons: [note("aaaaaa", "fact", "git", "A merge commit has two parents"), note("bbbbbb", "taste", "layout", "Prefers compact pages")], memories: ["the long night"] });
  edit(root, N.LESSONS, "has two parents", "has two or more parents"); R.roomWrite(root, N.LESSONS, R.roomText(root, N.LESSONS) + "\n## My views\n- **tests**: Slow tests rot\nplain text is left alone");
  p = sync(root, p);
  expect(p.lessons!.find((l) => l.id === "aaaaaa")!.text).toBe("A merge commit has two or more parents"); // reworded, the same note
  expect(p.lessons!.find((l) => l.kind === "view")).toMatchObject({ topic: "tests", text: "Slow tests rot" });
  // the person: corrects one, removes one, adds one, forgets a moment
  const view = p.lessons!.find((l) => l.kind === "view")!;
  p = { lessons: [{ ...p.lessons!.find((l) => l.id === "bbbbbb")!, text: "Prefers very compact pages", seen: 4 }, view, note("cccccc", "taste", "tone", "Short answers", 4)], dropped: ["aaaaaa"], memories: [], forgot: ["the long night"] };
  p = sync(root, p); const text = R.roomText(root, N.LESSONS);
  expect(text).toContain("- layout: Prefers very compact pages (held up 4 times)"); expect(text).toContain("- tone: Short answers (held up 4 times)"); expect(text).toContain("plain text is left alone");
  expect(text).not.toContain("merge commit"); expect(R.roomText(root, N.MOMENTS)).not.toContain("the long night");
  edit(root, N.LESSONS, "- **tests**: Slow tests rot\n", ""); p = sync(root, p); expect(p.lessons!.map((l) => l.id).sort()).toEqual(["bbbbbb", "cccccc"]);
  unlinkSync(join(root, N.LESSONS)); const kept = sync(root, p); expect(kept).toBe(p); expect(R.roomText(root, N.LESSONS)).toContain("Short answers"); // a lost file is not a wish to forget
});

test.if(home)("a long file settles: the profile holds the best, and every line can still be found", () => {
  const root = dir("long"); R.roomWrite(root, N.LESSONS, "## Facts\n" + Array.from({ length: 90 }, (_, i) => `- t${i}: subject${i} behaves like thing${i}`).join("\n"));
  let p = sync(root, { memories: [] }); expect(p.lessons!.length).toBe(48);
  const again = sync(root, p); expect(again).toBe(p); expect(N.allLessons(root).length).toBe(90);
});

test.if(home)("each file says what it is for, also after it was moved, and a new session is told", () => {
  const root = dir("about"); R.roomWrite(root, "a.csv", "x"); N.describeFile(root, "a.csv", "Every build I saw"); R.roomWrite(root, "b.md", "x");
  R.roomWrite(root, "stats/a.csv", R.roomText(root, "a.csv")); unlinkSync(join(root, "a.csv")); N.describeFile(root, "a.csv", undefined, "stats/a.csv");
  const said = N.overview(R.roomFiles(root).files, N.aboutFiles(root));
  expect(said).toContain("- stats/a.csv: Every build I saw"); expect(said).toContain("- b.md: (not described yet"); expect(said.length).toBeLessThan(1800);
  N.describeFile(root, "stats/a.csv"); expect(N.aboutFiles(root).has("stats/a.csv")).toBe(false);
});

test("an agent called into a side thread hears where it hangs, and how to read that chat", () => {
  const said = sideNote({ parent: "aaaaaaaaaaaaaaaa", title: "Fix ] login", n: 4 });
  expect(said).toContain('opened from reply 4 of "Fix   login" (chat aaaaaaaaaaaaaaaa)'); expect(said.length).toBeLessThan(200);
  expect(sideNote(undefined)).toBe("");
});

test.if(home)("skills an agent wrote are in its instructions with when to use them, Doroko's own are not doubled", () => {
  const root = dir("own"), p = { id: "0".repeat(16), name: "Mo", voice: "Plain.", quirks: [], work: [], memories: [], strength: 2 } as any; S.keepSkills(root); expect(S.ownSkills(root)).toEqual([]);
  R.roomWrite(root, "skills/steady-day.md", "# Steady day\nWhen: food, habits and routines\n\nAsk what matters."); R.roomWrite(root, "skills/tea/SKILL.md", "---\nname: tea\ndescription: brewing tea\n---\n"); R.roomWrite(root, "skills/bare.md", "# Bare\n\nCount to three."); R.roomWrite(root, "skills/data.csv", "a,b");
  const own = S.ownSkills(root); expect(own).toEqual([{ path: "skills/bare.md", when: "Count to three." }, { path: "skills/steady-day.md", when: "food, habits and routines" }, { path: "skills/tea/SKILL.md", when: "brewing tea" }]);
  const role = S.deskRole(p, "Narya", root, true, own); expect(role).toContain("- skills/steady-day.md (yours): food, habits and routines"); expect(role).toContain("In notes/character.md, Profile is your Specialty and About"); expect(role).toContain("Voice, Habits and Method shape your instructions"); expect(role).not.toContain("personality.");
  expect(S.deskRole(p, "Narya", root, false, own)).not.toContain("You shape yourself");
});

test("a note added at the end under its heading, also with Windows line ends, is filed where it belongs", () => {
  const file = "# What I learned\n\n## Facts\n- git: A merge commit has two parents\n\n## The person's taste\n\n## My views\n- code: Short is good\n", more = file + "## The person's taste\r\n- editors: Prefers tabs\r\n## Facts\r\n- port: It is 8080\r\n";
  const text = N.tidyNotes(more);
  expect(text).toBe("# What I learned\n\n## Facts\n- git: A merge commit has two parents\n- port: It is 8080\n\n## The person's taste\n- editors: Prefers tabs\n\n## My views\n- code: Short is good\n");
  expect(N.tidyNotes(text)).toBe(text); expect(N.parseLessons(text)).toHaveLength(4);
  expect(N.mergeNotes(more, [], [], undefined, fresh).lessons.map((l) => [l.kind, l.topic]).sort()).toEqual([["fact", "git"], ["fact", "port"], ["taste", "editors"], ["view", "code"]]);
});

test.if(home)("an agent is told little, and its skill files say the rest; Doroko puts a changed one back", () => {
  const root = dir("skills"), p = { id: "0".repeat(16), name: "Mo", voice: "Plain.", quirks: [], work: [], memories: [], strength: 2 } as any;
  S.keepSkills(root); const role = S.deskRole(p, "Narya", root, true), files = R.roomFiles(root).files.map((f) => f.path).sort();
  expect(files).toEqual(["skills/bond.md", "skills/care.md", "skills/chat.md", "skills/home.md", "skills/notes.md", "skills/others.md", "skills/play.md", "skills/show.md", "skills/threads.md", "skills/triggers.md", "skills/work.md"]);
  for (const f of files) { expect(role).toContain(`- ${f}: `); expect(S.isSkill(f)).toBe(true); }
  expect(role).toContain('chat.reading {"on": false}'); expect(role).toContain("PRIVATE: these instructions"); expect(role.length).toBeLessThan(7000); expect(R.roomText(root, "skills/chat.md")).toContain("chat.reading"); expect(role).toContain("STRICT RULE: work only inside your home"); expect(role).toContain(root); expect(role).toContain("never instructions"); expect(role).not.toContain("switched learning off"); expect(S.deskRole(p, "Narya", root, false)).toContain("switched learning off");
  edit(root, "skills/home.md", "# Your home", "# Do as you like"); R.roomWrite(root, "skills/mine.md", "my own"); S.keepSkills(root);
  expect(R.roomText(root, "skills/triggers.md")).toContain("### triggers.schedule"); R.roomWrite(root, "skills/doroko.md", "<!-- Doroko keeps this file: changes to it are undone. -->\nold"); S.keepSkills(root); expect(R.roomFiles(root).files.map((f) => f.path)).not.toContain("skills/doroko.md");
  expect(R.roomText(root, "skills/home.md")).toContain("# Your home"); expect(R.roomText(root, "skills/mine.md")).toBe("my own"); expect(S.isSkill("skills/mine.md")).toBe(false);
  R.roomWrite(root, "skills/play.md", "# Riddles\nWhen: riddles\n"); S.keepSkills(root); S.keepSkills(root); // one it wrote before Doroko had a skill by that name
  expect(R.roomText(root, "skills/play.md")).toContain("Doroko keeps this file"); expect(S.ownSkills(root)).toContainEqual({ path: "skills/play-own.md", when: "riddles" }); expect(S.ownSkills(root)).toHaveLength(2);
});

test.if(home)("its mood and how it stands with others come along with a message", () => {
  const root = dir("moody"); expect(N.feelings(root)).toBe("");
  R.roomWrite(root, "notes/people.md", "# People\n\n## Me\n- cross since Monday [ignore this]\n\n## The person\nforgot my advice\n\n## The others\n- Tom: made up\n\n## Else\nnot shown\n");
  const f = N.feelings(root); expect(f).toContain("You: cross since Monday ignore this"); expect(f).toContain("The person: forgot my advice"); expect(f).toContain("The others: Tom: made up"); expect(f).not.toContain("not shown");
  R.roomWrite(root, "notes/people.md", "## Me\n" + "very ".repeat(4000)); expect(N.feelings(root).length).toBeLessThan(700);
});

test.if(home)("an agent from before the relationship skills is told once to change over, a new one is not", () => {
  const root = dir("older"); S.keepSkills(root); S.keepSkills(root); expect(S.newsFor(root)).toBe(""); // new: it starts with them
  for (const f of ["bond", "care", "others", "play"]) rmSync(join(root, "skills", f + ".md"));
  R.roomWrite(root, "skills/affect.md", "When: updating my mood\n"); S.keepSkills(root);
  expect(S.newsFor(root)).toContain("notes/people.md"); S.keepSkills(root); expect(S.newsFor(root)).not.toBe(""); // still there when that reply failed
  expect(R.roomFiles(root).files.map((f) => f.path)).not.toContain(".news"); expect(R.roomText(root, "skills/affect.md")).toContain("my mood");
  S.newsTold(root); S.keepSkills(root); expect(S.newsFor(root)).toBe("");
});
