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

test.if(home)("nothing leads out of the room, and no settings, keys or odd names go in", () => {
  writeFileSync(join(top, "outside.txt"), "private");
  for (const bad of ["../outside.txt", "/etc/passwd", "C:/x.txt", "a/../../outside.txt", ".claude/settings.json", "a/.git/config", ".env", "opencode.json", "id_rsa", "x.pem", "a.txt:stream", "con", "nul.txt", "a.", "", "a//b", "a/b/c/d/e/f/g.txt"]) {
    expect(() => R.roomWrite(root, bad, "x")).toThrow(); expect(() => R.roomText(root, bad)).toThrow();
  }
  expect(R.roomPath("./notes\\a b.md")).toBe("notes/a b.md");
  let linked = true; try { symlinkSync(top, join(root, "way"), "junction"); } catch { linked = false; }
  if (linked) { expect(() => R.roomText(root, "way/outside.txt")).toThrow(); expect(() => R.roomWrite(root, "way/new.txt", "x")).toThrow(); expect(() => R.roomKeep(root, join(top, "outside.txt"), "way/copy.txt")).toThrow(); }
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

test("the page's requests for a room are checked", () => {
  const at = { persona: id, path: "a/b.md" };
  expect(validateRpc("desk.room.read", at)).toEqual({ ...at, offset: 0 });
  expect(validateRpc("desk.room.put", { ...at, offset: 3, data: "YWJj", last: true })).toEqual({ ...at, offset: 3, data: "YWJj", last: true });
  for (const path of ["../x", "/x", "a\\b", ".moving", "a/.x", "a:b"]) for (const m of ["read", "delete", "put"]) expect(validateRpc("desk.room." + m, { ...at, path, data: "", last: true })).toBeNull();
  expect(validateRpc("desk.room", { persona: "../../x" })).toBeNull(); expect(validateRpc("desk.room.read", { ...at, offset: -1 })).toBeNull(); expect(validateRpc("desk.room.put", { ...at, data: "A".repeat(ROOM.chunk * 2), last: true })).toBeNull();
});
