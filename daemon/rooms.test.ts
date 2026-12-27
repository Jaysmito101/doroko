import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRpc } from "../shared/rpc.ts";
import { ROOM } from "../shared/desk.ts";

// A home of its own: the real one is not touched, and temp folders inside the real AppData are protected, which would make every check here pass for the wrong reason.
const top = realpathSync(mkdtempSync(join(tmpdir(), "doroko-room-"))), root = join(top, "room"); mkdirSync(root);
const KEYS = ["LOCALAPPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"] as const, saved = KEYS.map((k) => process.env[k]);
for (const k of KEYS) process.env[k] = k === "HOME" || k === "USERPROFILE" ? top : join(top, "config");
const R = await import("./rooms.ts"), P = await import("./policy.ts"), W = await import("./workspaces.ts");
const home = !P.inDeny(root); // (the policy may have been read by another file already)
afterAll(() => { KEYS.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); rmSync(top, { recursive: true, force: true }); });
const id = "1122334455667788";
const runs = async () => { const m = await import("./roomrun.ts"); m.runner.cmd = () => [process.execPath, join(import.meta.dir, "main.ts"), "room-run"]; return m; };

test.if(home)("an agent keeps, extends, corrects and finds what it wrote", () => {
  R.roomAppend(root, "stats/builds.csv", "day,passed"); R.roomAppend(root, "stats/builds.csv", "mon,212\n"); R.roomAppend(root, "stats/builds.csv", "tue,213");
  expect(R.roomRead(root, "stats/builds.csv")).toMatchObject({ text: "day,passed\nmon,212\ntue,213\n", path: "stats/builds.csv" });
  R.roomEdit(root, "stats/builds.csv", "mon,212", "mon,$&210"); // taken as it is, not as a pattern
  expect(R.roomSearch(root, "MON 210")).toEqual([{ path: "stats/builds.csv", line: 2, text: "mon,$&210" }]);
  expect(() => R.roomEdit(root, "stats/builds.csv", ",", ";")).toThrow("3 times"); expect(() => R.roomEdit(root, "stats/builds.csv", "wed", "x")).toThrow("not in the file");
  R.roomMove(root, "stats/builds.csv", "builds.csv"); R.roomWrite(root, "list.md", Array.from({ length: 50 }, (_, i) => "line " + (i + 1)).join("\n"));
  const first = R.roomRead(root, "list.md", 1, 200); expect(first.nextLine).toBeGreaterThan(5); expect(R.roomRead(root, "list.md", first.nextLine, 200).text.startsWith("line " + first.nextLine)).toBe(true);
  expect(R.roomFiles(root).files.map((f) => f.path).sort()).toEqual(["builds.csv", "list.md"]);
  R.roomDelete(root, "builds.csv"); expect(R.roomFiles(root).files.length).toBe(1);
});

test.if(home)("nothing leads out of the room, and no settings, keys or odd names go in", () => {
  writeFileSync(join(top, "outside.txt"), "private");
  for (const bad of ["../outside.txt", "/etc/passwd", "C:/x.txt", "a/../../outside.txt", ".claude/settings.json", "a/.git/config", ".env", "opencode.json", "id_rsa", "x.pem", "a.txt:stream", "con", "nul.txt", "a.", "", "a//b", "a/b/c/d/e/f/g.txt"]) {
    expect(() => R.roomWrite(root, bad, "x")).toThrow(); expect(() => R.roomRead(root, bad)).toThrow();
  }
  expect(R.roomPath("./notes\\a b.md")).toBe("notes/a b.md");
  let linked = true; try { symlinkSync(top, join(root, "way"), "junction"); } catch { linked = false; }
  if (linked) { expect(() => R.roomRead(root, "way/outside.txt")).toThrow(); expect(() => R.roomWrite(root, "way/new.txt", "x")).toThrow(); expect(() => R.roomAppend(root, "way/outside.txt", "x")).toThrow(); expect(() => R.roomDelete(root, "way/outside.txt")).toThrow(); expect(() => R.roomKeep(root, join(top, "outside.txt"), "way/copy.txt")).toThrow(); }
  expect(readFileSync(join(top, "outside.txt"), "utf8")).toBe("private"); expect(existsSync(join(top, "new.txt"))).toBe(false);
});

test.if(home)("a room is no workspace, for anyone or anything, and moves in pieces", async () => {
  expect(R.hasRoom(id)).toBe(false);
  const here = R.roomOf(id); expect(here.startsWith(top)).toBe(true);
  expect(await W.list()).toEqual([]); for (const x of [id, "room-" + id]) { expect(() => W.get(x)).toThrow(); expect(() => W.resolveWorkspace(x)).toThrow(); }
  const big = Buffer.alloc(ROOM.chunk + 100, 7); writeFileSync(join(here, "data.sqlite"), big);
  const other = "8877665544332211"; let at = 0;
  for (;;) { const p = R.roomChunk(id, "data.sqlite", at), n = Buffer.from(p.data, "base64").length; R.roomPut(other, "db/data.sqlite", at, p.data, at + n >= p.size); at += n; if (at >= p.size) break; }
  expect(readFileSync(join(R.roomOf(other), "db/data.sqlite")).equals(big)).toBe(true);
  expect(() => R.roomPut(other, "db/late.bin", 5, "YWJj", true)).toThrow("missing");
  R.roomLeave(id); expect(R.hasRoom(id)).toBe(false); expect(existsSync(here + ".moved")).toBe(true); // set aside, not deleted
  R.roomGone(id); expect(existsSync(here + ".moved")).toBe(false); expect(R.hasRoom(other)).toBe(true);
});

test.if(home)("an agent runs scripts and queries on its own files, and they reach nothing else", async () => {
  const { runInRoom } = await runs(), run = (code: string) => runInRoom({ root, code }), sql = (q: string, params?: unknown[], db = "s.sqlite") => runInRoom({ root, db, sql: q, params });
  writeFileSync(join(top, "outside.txt"), "private");
  expect(await sql("CREATE TABLE wins (day TEXT, n INT); INSERT INTO wins VALUES ('mon', 3), ('tue', 5)")).toMatchObject({ ok: true, changes: 2 });
  expect(await sql("INSERT INTO wins VALUES (?, ?)", ["please attach; this", 4])).toMatchObject({ ok: true, changes: 1 });
  expect(await sql("SELECT sum(n) AS n FROM wins")).toMatchObject({ rows: [{ n: 12 }] });
  expect(await run(`room.write("t.csv", "a,1\\nb,2"); const n = room.read("t.csv").split("\\n").map((l) => +l.split(",")[1]).reduce((a, b) => a + b); console.log("sum", { n }); n + room.sql("s.sqlite", "SELECT count(*) AS c FROM wins")[0].c`)).toEqual({ ok: true, output: 'sum {"n":3}\n', result: 6 });
  // nothing of the host is there, and the folder's own rules hold
  expect((await run("[typeof process, typeof require, typeof Bun, typeof fetch, typeof setTimeout, typeof WebAssembly, typeof __call].join()")).result).toBe(Array(7).fill("undefined").join());
  const [far, mod, ctor] = await Promise.all([run('room.read("../outside.txt")'), run('import("node:fs").then((m) => { globalThis.fs = m; }); typeof fs'), run('console.log.constructor("return typeof process")() + room.read.constructor("return typeof Bun")()')]);
  expect(far.ok).toBe(false); expect(far.error).toContain("usable name"); expect(mod.result).not.toBe("object"); expect(ctor.result).toBe("undefinedundefined");
  const file = join(top, "outside.txt").replaceAll("\\", "/");
  for (const q of [`ATTACH '${file}' AS x`, `aTtAcH/**/DATABASE '${file}' AS x`, `VACUUM INTO '${file}.2'`, "PRAGMA writable_schema = 1", "SELECT load_extension('x')", "SELECT readfile('x')"]) expect((await sql(q)).ok).toBe(false);
  for (const db of ["../o.sqlite", "file:../o.sqlite", join(top, "o.sqlite"), ":memory:", "x.txt"]) expect((await sql("SELECT 1", undefined, db)).ok).toBe(false);
  expect(existsSync(file + ".2")).toBe(false); expect(readFileSync(file, "utf8")).toBe("private");
}, 30_000);

test.if(home)("a script or query that never ends is ended", async () => {
  const { runInRoom } = await runs();
  const [loop, memory, query] = await Promise.all([runInRoom({ root, ms: 1500, code: "for (;;);" }), runInRoom({ root, ms: 1500, code: "const a = []; for (;;) a.push('x'.repeat(1e6) + a.length)" }), runInRoom({ root, ms: 1500, db: "loop.sqlite", sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c" })]);
  expect(loop.error).toContain("stopped after"); expect(memory.ok).toBe(false); expect(query.error).toContain("stopped");
}, 30_000);

test("the page's requests for a room are checked", () => {
  const at = { persona: id, path: "a/b.md" };
  expect(validateRpc("desk.room.read", at)).toEqual({ ...at, offset: 0 });
  expect(validateRpc("desk.room.put", { ...at, offset: 3, data: "YWJj", last: true })).toEqual({ ...at, offset: 3, data: "YWJj", last: true });
  for (const path of ["../x", "/x", "a\\b", ".moving", "a/.x", "a:b"]) for (const m of ["read", "delete", "put"]) expect(validateRpc("desk.room." + m, { ...at, path, data: "", last: true })).toBeNull();
  expect(validateRpc("desk.room", { persona: "../../x" })).toBeNull(); expect(validateRpc("desk.room.read", { ...at, offset: -1 })).toBeNull(); expect(validateRpc("desk.room.put", { ...at, data: "A".repeat(ROOM.chunk * 2), last: true })).toBeNull();
});
