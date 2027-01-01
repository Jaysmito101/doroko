import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editorName } from "../shared/editor.ts";
import { validateRpc } from "../shared/rpc.ts";
import { Client, dorokoDir, newKey, type Status } from "./client.ts";

// both ends for real, over the system's own pipe
const names = ["LOCALAPPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"] as const, was = names.map((n) => process.env[n]), tmp = mkdtempSync(join(tmpdir(), "dk-ed-"));
for (const n of names) process.env[n] = tmp;
const { configDir } = await import("../daemon/paths.ts"), ed = await import("../daemon/editor.ts"), { loadIdentity } = await import("../daemon/identity.ts"), { setKey } = await import("../daemon/policycli.ts");
if (!configDir().startsWith(tmp)) throw new Error("not isolated");
mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "config.json"), JSON.stringify({ deviceId: "dev-1", app: "https://app.example" }));
setKey("editor.enabled", "on");
const quiet = { info() {}, warn() {} }, me = loadIdentity(configDir()), asked: [string, unknown][] = [];
const serve = (identity = me) => ed.serve({ identity, logger: quiet, answer: async (m, p) => { asked.push([m, p]); if (m === "chat.threads") await Bun.sleep(30); return m === "chat.stop" ? { ok: false, error: "no" } : { ok: true, result: { m, big: m === "chat.threads" ? "ü".repeat(400_000) : "" } }; } });
let up: ReturnType<typeof serve> | undefined; const clients: Client[] = [];
const until = async (f: () => unknown, ms = 6000) => { for (const t = Date.now(); Date.now() - t < ms; await Bun.sleep(20)) if (f()) return; throw new Error("timed out: " + clients.map((c) => JSON.stringify(c.status))); };
function client(key = newKey(), known?: string) {
  const seen: Status[] = [], c: Client & { pk?: string; seen: Status[]; k: typeof key } = Object.assign(new Client({ dir: dorokoDir(), name: "VS Code", key: async () => key, known: () => c.pk, learn: (pk) => { c.pk = pk; }, changed: (s) => seen.push(s) }), { pk: known, seen, k: key });
  clients.push(c); c.start(); return c;
}
const ready = (c: Client) => until(() => c.status.s === "ready"), waiting = async (c: Client) => { await until(() => c.status.s === "wait" && ed.state()?.waiting.some((w) => w.code === (c.status as { code: string }).code)); return ed.state()!.waiting.find((w) => w.code === (c.status as { code: string }).code)!; };
beforeEach(() => { clients.splice(0).forEach((c) => c.stop()); up?.stop(); asked.length = 0; rmSync(join(configDir(), "editors.json"), { force: true }); up = serve(); });
afterAll(() => { clients.forEach((c) => c.stop()); up?.stop(); names.forEach((n, i) => { if (was[i] === undefined) delete process.env[n]; else process.env[n] = was[i]; }); rmSync(tmp, { recursive: true, force: true }); });

test("an editor waits with a code, is approved once, and connects by itself from then on", async () => {
  const c = client(), w = await waiting(c);
  expect(w.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await expect(c.call("chat.threads")).rejects.toThrow("not connected");
  expect(asked).toEqual([]);
  ed.approve(w.pk, "here"); await ready(c);
  expect(c.status).toMatchObject({ dev: "dev-1", app: "https://app.example/" });
  const [a, b] = await Promise.all([c.call("chat.threads"), c.call("ws.list")]);
  expect([a.big.length, b.m]).toEqual([400_000, "ws.list"]);
  expect(ed.view()).toMatchObject({ enabled: true, waiting: [], trusted: [{ name: "VS Code", on: true }] });
  const again = client(c.k, c.pk); await ready(again);
  expect(again.seen.some((s) => s.s === "wait")).toBe(false);
  up!.stop(); up = serve(); // Doroko starts again, at another pipe
  await until(() => c.status.s !== "ready"); await ready(c);
}, 20_000);
test("it gets chats and nothing else, and removing it ends the connection", async () => {
  const c = client(); ed.approve((await waiting(c)).pk, "here"); await ready(c);
  for (const m of ["account.pin", "terminal.shells", "fs.write", "chat.secret", "chat.delete", "editor.set", "daemon.uninstall", "backup.start", "policy.set", "peer.rpc", "__proto__"]) await expect(c.call(m)).rejects.toThrow("not available in the editor");
  await expect(c.call("chat.stop")).rejects.toThrow("no");
  expect(asked.map((x) => x[0])).toEqual(["chat.stop"]);
  ed.remove((await ed.view()).trusted[0]!.pk);
  await until(() => c.status.s === "wait"); // it has to ask again
});
test("a Doroko with another key is not trusted again by itself", async () => {
  const c = client(); ed.approve((await waiting(c)).pk, "here"); await ready(c);
  const other = join(tmp, "other"); mkdirSync(other); up!.stop(); up = serve(loadIdentity(other));
  await until(() => c.status.s === "changed");
  expect(ed.state()!.waiting).toEqual([]); // it told that one nothing
});
test("somebody who cannot sign, says too much, or asks first is cut off", async () => {
  await until(() => ed.state());
  const pipe = JSON.parse(readFileSync(join(configDir(), "editor.json"), "utf8")).pipe as string;
  const raw = (text: string) => new Promise<string>((done) => { let got = ""; const s = connect(pipe, () => s.write(text)); s.on("data", (d) => { got += d; }); s.on("error", () => {}); s.on("close", () => done(got)); });
  const bad = { t: "auth", nonce: "0".repeat(32), pk: "0".repeat(64), name: "x", sig: "0".repeat(128) };
  for (const t of [JSON.stringify(bad) + "\n", "x".repeat(9000), '{"id":1,"m":"chat.threads","p":{}}\n', "nonsense\n"]) expect((await raw(t)).trim().split("\n")).toHaveLength(1); // only its hello
  expect([asked, ed.state()!.waiting]).toEqual([[], []]);
});
test("names and requests", () => {
  expect(editorName("VS\u202eCode\n")).toBe("VS Code");
  expect(validateRpc("editor.set", { pk: "a".repeat(64), trust: true })).toEqual({ pk: "a".repeat(64), trust: true });
  expect(validateRpc("editor.set", { pk: "../x", trust: true })).toBeNull();
  expect(() => ed.approve("a".repeat(64), "here")).toThrow("no longer waiting");
});
