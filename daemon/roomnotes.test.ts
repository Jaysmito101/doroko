import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Turn } from "../shared/agentchat.ts";
import type { Lesson } from "../shared/lessons.ts";
import { workNote } from "./agentcontext.ts";

const top = realpathSync(mkdtempSync(join(tmpdir(), "doroko-notes-"))), KEYS = ["LOCALAPPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"] as const, saved = KEYS.map((k) => process.env[k]);
for (const k of KEYS) process.env[k] = k === "HOME" || k === "USERPROFILE" ? top : join(top, "config");
const N = await import("./roomnotes.ts"), R = await import("./rooms.ts"), P = await import("./policy.ts");
const home = !P.inDeny(join(top, "x"));
afterAll(() => { KEYS.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); rmSync(top, { recursive: true, force: true }); });
let n = 0; const fresh = () => (++n).toString(16).padStart(6, "0"), dir = (name: string) => { const d = join(top, name); mkdirSync(d); return d; };
const note = (id: string, kind: Lesson["kind"], topic: string, text: string, seen = 1): Lesson => ({ id, kind, topic, text, seen, first: 1, at: 1 });
type Who = { lessons?: Lesson[]; dropped?: string[]; memories: string[]; forgot?: string[] };
/** As personas.learned would. */
const sync = (root: string, p: Who): Who => { const v = N.syncNotes(root, p, fresh); return v ? { ...p, ...(v.lessons ? { lessons: v.lessons } : {}), dropped: [...(p.dropped ?? []), ...(v.gone ?? [])], ...(v.memories ? { memories: v.memories } : {}) } : p; };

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
  R.roomEdit(root, N.LESSONS, "has two parents", "has two or more parents"); R.roomAppend(root, N.LESSONS, "\n## My views\n- **tests**: Slow tests rot\nplain text is left alone");
  p = sync(root, p);
  expect(p.lessons!.find((l) => l.id === "aaaaaa")!.text).toBe("A merge commit has two or more parents"); // reworded, the same note
  expect(p.lessons!.find((l) => l.kind === "view")).toMatchObject({ topic: "tests", text: "Slow tests rot" });
  // the person: corrects one, removes one, adds one, forgets a moment
  const view = p.lessons!.find((l) => l.kind === "view")!;
  p = { lessons: [{ ...p.lessons!.find((l) => l.id === "bbbbbb")!, text: "Prefers very compact pages", seen: 4 }, view, note("cccccc", "taste", "tone", "Short answers", 4)], dropped: ["aaaaaa"], memories: [], forgot: ["the long night"] };
  p = sync(root, p); const text = R.roomText(root, N.LESSONS);
  expect(text).toContain("- layout: Prefers very compact pages (held up 4 times)"); expect(text).toContain("- tone: Short answers (held up 4 times)"); expect(text).toContain("plain text is left alone");
  expect(text).not.toContain("merge commit"); expect(R.roomText(root, N.MOMENTS)).not.toContain("the long night");
  R.roomEdit(root, N.LESSONS, "- **tests**: Slow tests rot\n", ""); p = sync(root, p); expect(p.lessons!.map((l) => l.id).sort()).toEqual(["bbbbbb", "cccccc"]);
  unlinkSync(join(root, N.LESSONS)); const kept = sync(root, p); expect(kept).toBe(p); expect(R.roomText(root, N.LESSONS)).toContain("Short answers"); // a lost file is not a wish to forget
});

test.if(home)("a long file settles: the profile holds the best, and every line can still be found", () => {
  const root = dir("long"); R.roomWrite(root, N.LESSONS, "## Facts\n" + Array.from({ length: 90 }, (_, i) => `- t${i}: subject${i} behaves like thing${i}`).join("\n"));
  let p = sync(root, { memories: [] }); expect(p.lessons!.length).toBe(48);
  const again = sync(root, p); expect(again).toBe(p); expect(N.allLessons(root).length).toBe(90);
});

test.if(home)("each file says what it is for, also after it was moved, and a new session is told", () => {
  const root = dir("about"); R.roomWrite(root, "a.csv", "x"); N.describeFile(root, "a.csv", "Every build I saw"); R.roomWrite(root, "b.md", "x");
  R.roomMove(root, "a.csv", "stats/a.csv"); N.describeFile(root, "a.csv", undefined, "stats/a.csv");
  const said = N.overview(R.roomFiles(root).files, N.aboutFiles(root));
  expect(said).toContain("- stats/a.csv: Every build I saw"); expect(said).toContain("- b.md: (not described yet"); expect(said.length).toBeLessThan(1800);
  N.describeFile(root, "stats/a.csv"); expect(N.aboutFiles(root).has("stats/a.csv")).toBe(false);
});

test("a called agent hears where the chat hangs and which project files it changed, by name and only the project's", () => {
  const tool = (name: string, input: unknown, status = "ok") => ({ k: "tool", id: "x", name, input: JSON.stringify(input), status, output: "" }), turn = (...blocks: unknown[]) => ({ blocks }) as unknown as Turn;
  const said = workNote([turn(tool("Edit", { file_path: "C:\\work\\app\\src\\old.ts" })), turn(tool("Write", { file_path: "C:/work/app/web/new.tsx" }), tool("Read", { file_path: "C:/work/app/seen.ts" }), tool("Edit", { file_path: "C:/Users/me/.ssh/config" }), tool("Edit", { file_path: "bad.ts" }, "error"), tool("file_change", { changes: [{ path: "docs/a.md" }] }))], "C:\\work\\app", { title: "Fix ] login", n: 4 });
  expect(said).toContain("docs/a.md, web/new.tsx, src/old.ts"); expect(said).toContain('side thread, opened from reply 4 of "Fix   login"');
  for (const x of ["seen.ts", ".ssh", "bad.ts", "C:"]) expect(said).not.toContain(x);
  expect(workNote([turn()], "C:/work/app")).toBe("");
});
