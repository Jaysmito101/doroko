import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backUp } from "../web/backup.ts";
import { cleanPassword, newPassword, newSalt, partKey, passwordKey } from "../shared/backup.ts";
import { validateRpc } from "../shared/rpc.ts";

const names = ["LOCALAPPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"] as const, saved = names.map((n) => process.env[n]), tmp = mkdtempSync(join(tmpdir(), "doroko-bak-"));
const b = await import("./backup.ts"), { configDir } = await import("./paths.ts"), { homedir } = await import("node:os");
/** A computer of its own. */
let n = 0;
function computer() {
  const h = join(tmp, "pc" + ++n);
  process.env.HOME = process.env.USERPROFILE = h; process.env.LOCALAPPDATA = join(h, "local"); process.env.XDG_CONFIG_HOME = join(h, "cfg");
  if (!configDir().startsWith(tmp) || !homedir().startsWith(tmp)) throw new Error("not isolated");
  mkdirSync(configDir(), { recursive: true });
  return { home: h, dir: configDir(), rooms: join(h, ".doroko-agents") };
}
const put = (dir: string, files: Record<string, string | Uint8Array>) => { for (const [f, v] of Object.entries(files)) { const p = join(dir, f); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, v); } };
const read = (...p: string[]) => readFileSync(join(...p), "utf8");
const ROOM = "0123456789abcdef", big = randomBytes(3 * 1024 * 1024 + 7);
function filled(name = "one") {
  const pc = computer();
  put(pc.dir, { "identity.json": "KEY-" + name, "account.json": "ACC-" + name, "config.json": "{}", "personas.json": "P-" + name, "policy.json": "{\"readOnly\":true}", "notes/w/a.md": "note", "agent-threads/x.json": "chat", "agent-uploads/big.bin": big,
    "empty.json": "", "doroko.exe": "binary", "daemon.log": "log", "status.json": "{}", "release-state.json": "{}", "card-worktrees/c/file": "x", "before-restore-1/a": "old" });
  put(pc.rooms, { [`${ROOM}/lists/books.md`]: "books", [`${ROOM}/node_modules/x/i.js`]: "no" });
  const db = new Database(join(pc.dir, "mesh.sqlite")); db.exec("CREATE TABLE t(a)"); db.query("INSERT INTO t VALUES (?)").run(name); db.close(true);
  return pc;
}
const salt = newSalt(), key = await passwordKey("a good long password", salt);
let count = 0;
async function saveTo(keys = true, name = "one") {
  const file = join(tmp, `b${++count}.doroko`), part = newSalt();
  const made = await b.writePart(file, { key: partKey(key, part), salt, part, keys, device: { id: "dev-" + name, name } });
  return { file, made };
}
const ready = async () => {};
beforeEach(() => { computer(); });
afterAll(() => { names.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); rmSync(tmp, { recursive: true, force: true }); });

test("everything comes back on a new computer, without programs, logs and working copies", async () => {
  filled();
  const { file, made } = await saveTo();
  expect(made.left).toEqual([]);
  expect(readFileSync(file).includes("KEY-one")).toBe(false);
  const parts = b.partsOf(file), to = computer();
  expect(parts).toHaveLength(1);
  expect(await b.lookAt(file, parts[0]!, key)).toMatchObject({ device: { id: "dev-one", name: "one" }, keys: true });
  const r = await b.restorePart(file, parts[0]!, key, false, ready);
  expect(r).toMatchObject({ files: made.files, left: [], aside: [] });
  expect(readdirSync(to.dir).sort()).toEqual(["account.json", "agent-threads", "agent-uploads", "config.json", "empty.json", "identity.json", "mesh.sqlite", "notes", "personas.json", "policy.json"]);
  expect(readFileSync(join(to.dir, "agent-uploads/big.bin")).equals(Buffer.from(big))).toBe(true);
  expect(read(to.rooms, ROOM, "lists/books.md")).toBe("books");
  expect(existsSync(join(to.rooms, ROOM, "node_modules"))).toBe(false);
  const db = new Database(join(to.dir, "mesh.sqlite")); expect(db.query("SELECT a FROM t").get()).toEqual({ a: "one" }); db.close(true);
});

test("a device of an account keeps its keys, its own record and its program; what it had is put aside", async () => {
  filled("old");
  const { file } = await saveTo(true, "old"), to = filled("new");
  put(to.dir, { "activity.jsonl": "mine", "newer.json": "later" });
  const r = await b.restorePart(file, b.partsOf(file)[0]!, key, true, ready);
  expect([read(to.dir, "identity.json"), read(to.dir, "account.json"), read(to.dir, "activity.jsonl"), read(to.dir, "doroko.exe"), read(to.dir, "card-worktrees/c/file")]).toEqual(["KEY-new", "ACC-new", "mine", "binary", "x"]);
  expect(read(to.dir, "personas.json")).toBe("P-old");
  expect(existsSync(join(to.dir, "newer.json"))).toBe(false);
  expect(r.aside).toHaveLength(2);
  expect([read(r.aside[0]!, "newer.json"), read(r.aside[0]!, "personas.json")]).toEqual(["later", "P-new"]);
  expect(existsSync(r.settings!)).toBe(true); // to be merged with the settings here
});

test("a wrong password, a changed byte, a missing end and a missing frame are noticed before anything is touched", async () => {
  filled();
  const { file } = await saveTo(), good = readFileSync(file), part = b.partsOf(file)[0]!, to = filled("here");
  const before = readdirSync(to.dir).sort(), bad = join(tmp, "bad.doroko");
  await expect(b.lookAt(file, part, await passwordKey("another long password", salt))).rejects.toThrow("Wrong password");
  const flipped = Buffer.from(good); flipped[good.length - 20]! ^= 1; writeFileSync(bad, flipped);
  let stopped = false;
  await expect(b.restorePart(bad, b.partsOf(bad)[0]!, key, true, async () => { stopped = true; })).rejects.toThrow("damaged");
  writeFileSync(bad, good.subarray(0, good.length - 1));
  expect(() => b.partsOf(bad)).toThrow("damaged");
  const first = 4 + (good.readUInt32BE(part.from) & 0x7fffffff); // without its first frame
  writeFileSync(bad, Buffer.concat([good.subarray(0, part.from), good.subarray(part.from + first)]));
  await expect(b.restorePart(bad, b.partsOf(bad)[0]!, key, true, ready)).rejects.toThrow();
  writeFileSync(bad, "hello"); expect(() => b.partsOf(bad)).toThrow("not a Doroko backup");
  expect(stopped).toBe(false);
  expect(readdirSync(to.dir).sort()).toEqual(before);
  expect(read(to.dir, "personas.json")).toBe("P-here");
});

test("when the exchange fails everything is where it was", async () => {
  filled();
  const { file } = await saveTo(), to = filled("here"), before = readdirSync(to.dir).sort();
  await expect(b.restorePart(file, b.partsOf(file)[0]!, key, true, async () => { throw new Error("still running"); })).rejects.toThrow("still running");
  expect(readdirSync(to.dir).sort()).toEqual(before);
  // something appears in the way after the old files were moved: the second half fails
  rmSync(to.rooms, { recursive: true });
  const fs = await import("node:fs"); // the folder for the homes goes, so the last move has nothing to move
  await expect(b.restorePart(file, b.partsOf(file)[0]!, key, true, async () => { for (const n of fs.readdirSync(to.home)) if (n.startsWith(".doroko-agents.new-")) rmSync(join(to.home, n), { recursive: true }); })).rejects.toThrow("Nothing was changed");
  expect(readdirSync(to.dir).sort()).toEqual(before);
  expect(read(to.dir, "personas.json")).toBe("P-here");
});

test("a file can only go where a backup has files", () => {
  for (const p of ["data/../x", "data//x", "data/a\\..\\x", "../x", "/etc/x", "data", "rooms/x/y", "rooms/../y", "data/doroko.exe", "data/DOROKO.EXE", "data/launch.vbs", "data/release-state.json", "data/a\0", "data/evil.ps1", "data/DOROKO~1.EXE", "data/bridge/x"]) expect([p, b.placeOf(p)]).toEqual([p, null]);
  if (process.platform === "win32") for (const p of ["data/a:b", "data/notes/x:y", "data/notes/con", "data/notes/x."]) expect(b.placeOf(p)).toBeNull();
  expect(b.placeOf(`rooms/${ROOM}/a/b.md`)).toEqual({ root: "rooms", parts: [ROOM, "a", "b.md"] });
});

test("a browser puts the parts of several devices in one file, without their keys, and one that fails is left out", async () => {
  const pcs = { one: filled("one"), two: filled("two") }, use = (pc: { home: string }) => { process.env.HOME = process.env.USERPROFILE = pc.home; process.env.LOCALAPPDATA = join(pc.home, "local"); process.env.XDG_CONFIG_HOME = join(pc.home, "cfg"); };
  const jobs: string[] = [], said: Record<string, string> = {};
  // both share this process, so they take turns
  let turn = Promise.resolve();
  const call = async (dev: string, method: string, params: Record<string, unknown>): Promise<any> => {
    const p = validateRpc(method, params) as any; if (!p) throw new Error("invalid request");
    if (dev === "off") throw new Error("device offline");
    if (method === "backup.start") { let free!: () => void; const before = turn; turn = new Promise((r) => { free = r; }); await before; use(pcs[dev as "one"]); const r = b.startBackup(p, { id: dev, name: dev }); jobs.push(JSON.stringify(p)); ends.set(r.id, free); return r; }
    if (method === "backup.read") return b.readBackup(p.id, p.offset);
    const r = b.endBackup(p.id); ends.get(p.id)?.(); return r;
  };
  const ends = new Map<string, () => void>(), password = newPassword();
  const blob = await backUp(["one", "two", "off"].map((id) => ({ id, name: id, online: true, protocol: 99 })), password, (d, p) => { said[d] = p.state; }, () => false, call);
  expect(said).toEqual({ one: "done", two: "done", off: "failed" });
  expect(jobs.join()).not.toContain(password);
  const file = join(tmp, "all.doroko"); writeFileSync(file, new Uint8Array(await blob!.arrayBuffer()));
  const parts = b.partsOf(file), k = await passwordKey(password.toLowerCase().replaceAll("-", " "), parts[0]!.header.salt), who = [];
  for (const p of parts) { const a = await b.lookAt(file, p, k); expect(a.keys).toBe(false); who.push(a.device.id); }
  expect(who).toEqual(["one", "two"]);
  const to = computer();
  await b.restorePart(file, parts[1]!, k, true, ready);
  expect(read(to.dir, "personas.json")).toBe("P-two");
  for (const f of ["identity.json", "account.json", "config.json"]) expect(existsSync(join(to.dir, f))).toBe(false);
  for (const pc of Object.values(pcs)) expect(readdirSync(join(pc.dir, "backup-tmp"))).toEqual([]);
}, 30_000);

test("requests", () => {
  const h = "0".repeat(32);
  expect(validateRpc("backup.start", { key: h + h, salt: h, part: h, path: "/x" })).toEqual({ key: h + h, salt: h, part: h });
  expect(validateRpc("backup.start", { key: h, salt: h, part: h })).toBeNull();
  expect(validateRpc("backup.read", { id: "0".repeat(16), offset: -1 })).toBeNull();
  expect(validateRpc("backup.read", { id: "../x", offset: 0 })).toBeNull();
  expect(cleanPassword(" My own Password 1 ")).toBe("My own Password 1");
});
