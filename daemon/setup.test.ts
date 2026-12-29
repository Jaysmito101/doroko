// Sorts after agents.test.ts, which must be the first file to import the daemon (see the note in chatthreads.test.ts).
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nostrBoard } from "../shared/board.ts";
import { PUBLIC_RELAYS } from "../shared/meet.ts";
import { Meeting } from "../shared/meeting.ts";
import { SETUP_HELLO, SETUP_LABEL, setupKeys } from "../shared/setup.ts";
import { testRelay } from "../scripts/test-relay.ts";
import { codec } from "./codec.ts";

const dir = mkdtempSync(join(tmpdir(), "doroko-setup-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME };
process.env.LOCALAPPDATA = dir; process.env.XDG_CONFIG_HOME = dir; process.env.HOME = dir;
const setup = await import("./setup.ts"), config = await import("./config.ts"), { configDir } = await import("./paths.ts"), { fetchRelease } = await import("./update.ts");
const quiet = { info() {}, warn() {}, error() {} } as any, acct = "ab".repeat(32), file = () => join(configDir(), "setup.json");
const relay = testRelay();
afterAll(() => {
  relay.stop();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; }
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
});
beforeEach(() => { rmSync(configDir(), { recursive: true, force: true }); mkdirSync(configDir(), { recursive: true }); config.saveConfig({ deviceId: "abcdefgh12345678" }); });

test("a device needs no server in its settings, and says so where one is needed", () => {
  const c = config.loadConfig();
  expect(config.hasServer(c)).toBe(false); expect(config.appUrl(c)).toBe("");
  expect(() => config.serverOf(c)).toThrow("uses no Doroko server");
  expect(config.appUrl({ ...c, app: "https://me.github.io/doroko" })).toBe("https://me.github.io/doroko/");
});
test("the code is not kept, and what comes from it lapses", async () => {
  const { code, relays } = await setup.begin(acct);
  expect(relays).toEqual(PUBLIC_RELAYS);
  expect(readFileSync(file(), "utf8")).not.toContain(code);
  expect(setup.waiting()?.secret).toBe((await setupKeys(code)).meet);
  expect(setup.waiting(Date.now() + 10 * 60_000 + 1)).toBeNull();
  writeFileSync(file(), JSON.stringify({ ...JSON.parse(readFileSync(file(), "utf8")), until: Date.now() + 86400_000 }));
  expect(setup.waiting()).toBeNull(); // nobody can make it wait longer
  await expect(setup.begin(acct, ["http://not-a-relay"])).rejects.toThrow("wss://");
});
test("whoever has the code reaches the waiting device, for its setup and nothing else", async () => {
  const { code } = await setup.begin(acct, [relay.url]), stop = setup.watch(quiet, 50);
  const ask = async (c: string, method: string, params: unknown, ms = 5000) => { const m = new Meeting({ secret: (await setupKeys(c)).meet, boards: [nostrBoard(relay.url)], codec }); try { return (await m.ask<any>(SETUP_LABEL, method, params, ms)).value; } finally { m.close(); } };
  expect(await ask(code, SETUP_HELLO, { app: "https://me.github.io/doroko/", releases: "http://evil.example" })).toMatchObject({ id: "abcdefgh12345678" });
  expect(config.loadConfig()).toEqual({ deviceId: "abcdefgh12345678", app: "https://me.github.io/doroko" });
  for (const m of ["account.pin", "fs.list", "daemon.update"]) await expect(ask(code, m, {})).rejects.toThrow("invalid request");
  const other = (await setup.begin(acct, [relay.url])).code; // a new code: the old one stops working
  expect(await ask(other, SETUP_HELLO, {})).toMatchObject({ id: "abcdefgh12345678" });
  await expect(ask(code, SETUP_HELLO, {}, 700)).rejects.toThrow("did not answer");
  setup.clear(); await Bun.sleep(150);
  expect(existsSync(file())).toBe(false); expect(relay.labels()).toEqual([]);
  stop();
}, 20_000);
test("a device that uses a server does not take another place for its updates", async () => {
  config.saveConfig({ deviceId: "abcdefgh12345678", server: "https://doroko.example.com" });
  await setup.answer(quiet, SETUP_HELLO, { app: "https://evil.example", releases: "https://evil.example/r" });
  expect(config.loadConfig()).toEqual({ deviceId: "abcdefgh12345678", server: "https://doroko.example.com" });
});
test("without a server, releases come from beside the web app", async () => {
  const site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => new URL(r.url).pathname === "/junk/release.sig.json" ? Response.json({ version: "9.9.9" }) : new Response("", { status: 404 }) }), at = `http://127.0.0.1:${site.port}`;
  await expect(fetchRelease({ deviceId: "x" })).rejects.toThrow("doroko server");
  await expect(fetchRelease({ deviceId: "x", app: at })).rejects.toThrow("no signed release");
  await expect(fetchRelease({ deviceId: "x", app: at + "/junk" })).rejects.toThrow("unexpected release data");
  site.stop(true);
});
