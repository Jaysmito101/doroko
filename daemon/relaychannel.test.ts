import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initiateKeyExchange } from "../shared/pqc.ts";
import { RelayPipe, type RelayBody } from "../shared/relay.ts";
import type { TerminalDeviceMsg } from "../shared/protocol.ts";

// The tab's real channel code (web/rtcrpc.ts) against the device's (daemon/rtcrpc.ts), where WebRTC finds no path: Bun has no
// RTCPeerConnection, which is a browser that cannot use it. The server's relay between them is two pipes.
const tmp = mkdtempSync(join(tmpdir(), "doroko-relay-"));
const prior = Object.fromEntries(["HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_CONFIG_HOME"].map((k) => [k, process.env[k]]));
for (const k of Object.keys(prior)) process.env[k] = tmp;
const g = globalThis as any, hadWindow = g.window;
g.window ??= new EventTarget();
const device = await import("./rtcrpc.ts");
const web = await import("../web/rtcrpc.ts");
const terminal = await import("./terminal.ts");
const acct = await (await import("./testaccount.ts")).authorizeTestDevice("d1");
const log = { info() {}, warn() {}, error() {} } as any;
afterAll(() => {
  web.closeAllChannels(); device.closeAll(); terminal.closeAll();
  if (hadWindow === undefined) delete g.window;
  for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(tmp, { recursive: true, force: true });
});
const until = async (ok: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await Bun.sleep(10); expect(ok()).toBe(true); };

let relayOn = true, cut = () => {}, carried = "", opens = 0;
const back: string[] = [], ran: string[] = [], asked: any[] = [], shell: any[] = [];
const far = new Map<string, RelayPipe>();
const later = (f: () => void) => { setTimeout(f, 1); };
web.configureRtc({
  ice: async () => ({ servers: [], relay: relayOn, sure: true }),
  relay: (_dev, ch) => {
    let near!: RelayPipe;
    const other = new RelayPipe(ch, (b: RelayBody) => { carried += JSON.stringify(b); later(() => near.receive(b)); });
    near = new RelayPipe(ch, (b: RelayBody) => { carried += JSON.stringify(b); later(() => other.receive(b)); });
    far.set(ch, other);
    cut = () => { near.finish("cut"); other.finish("cut"); };
    return near;
  },
  signal: async (_dev, p) => {
    if (!p.relay) throw new Error("only the relay was expected");
    opens++;
    return device.open(log, p as any, async (method, params) => {
      if (method === "mesh.signal") { asked.push(params); return { ok: true, result: { sealed: "answer" } }; }
      ran.push(method);
      if (method === "slow") await Bun.sleep(150);
      return { ok: true, result: { method, params } };
    }, false, (ch) => far.get(ch)!);
  },
  onTerminal: (_dev, e) => { if (e) shell.push(e); }, onChange() {}, onBack: (d) => { back.push(d); }, busy: () => false,
});

test("without a path for WebRTC, the server's relay carries the channel, sealed", async () => {
  device.setReach(() => ["dev-b"]);
  const big = "private words ".repeat(20_000);
  expect(await web.rtcRequest<any>("dev-a", "echo", { big })).toEqual({ method: "echo", params: { big } });
  expect(web.rtcRoute("dev-a")).toBe("server");
  expect(carried).not.toContain("private words");
  expect(Buffer.from(carried, "base64").toString("latin1")).not.toContain("private words");
});

test("a relay that is cut mid-request is opened again; the request ran once and is answered, and what was missed is asked for", async () => {
  const before = opens, answer = web.rtcRequest<any>("dev-a", "slow", {});
  await until(() => ran.includes("slow"));
  cut();
  expect((await answer).method).toBe("slow");
  expect(ran.filter((m) => m === "slow").length).toBe(1);
  expect(opens).toBe(before + 1);
  expect(back).toEqual(["dev-a"]);
});

test("an open channel says which devices it leads to, and introduces the tab to them", async () => {
  await until(() => web.reachable("dev-b"));
  expect(web.reachable("dev-c")).toBe(false);
  const ways = web.introductions<any>("dev-b", "e2e.open", { offer: 1 });
  expect(ways.length).toBe(1);
  expect(await ways[0]!()).toEqual({ value: { sealed: "answer" }, via: { by: "device", id: "dev-a" } });
  expect(asked).toEqual([{ to: "dev-b", method: "e2e.open", params: { offer: 1 } }]);
});

test("with the relay off, a pair without a path stays unconnected and says why", async () => {
  relayOn = false; web.forgetIce();
  await expect(web.rtcRequest("dev-z", "echo", {})).rejects.toThrow(/does not support WebRTC/);
  relayOn = true; web.forgetIce();
}, 30_000);

test("a shell without a path of its own works inside its sealed session, in order", async () => {
  const shells = terminal.shellsAvailable(), sh = shells.find((s) => s.id === "cmd") ?? shells.find((s) => s.id === "sh") ?? shells[0];
  if (!sh) return;
  // a stand-in for the shell process: it shows what is typed, and repeats each line in capitals
  const spawn = Bun.spawn;
  let line = "";
  (Bun as any).spawn = (_cmd: unknown, o: any) => {
    const say = (s: string) => o.terminal.data(null, new TextEncoder().encode(s));
    return { kill() {}, exited: new Promise(() => {}), terminal: { resize(c: number, r: number) { sizes.push([c, r]); }, close() {}, write(d: string) { say(d); line += d; if (line.endsWith("\r")) { say(line.toUpperCase()); line = ""; } } } };
  };
  const sizes: number[][] = [];
  const session = "0123456789abcdef0123", kx = initiateKeyExchange(), got: TerminalDeviceMsg[] = [];
  const say = (m: any) => terminal.handleMessage(log, m, (e) => { got.push(e); });
  say({ t: "terminal", session, action: "open", shell: sh.id, cols: 80, rows: 24, e2e: kx.offer, client: acct.proof("terminal", kx.offer) });
  await until(() => got.length > 0);
  (Bun as any).spawn = spawn;
  expect(got[0]).toMatchObject({ event: "ready" });
  const sess = await kx.finish((got[0] as any).e2e);
  const send = async (v: unknown) => say({ t: "terminal", session, action: "e2e", ...await sess.encrypt("c", v) });
  await send({ k: "inline" });
  await send({ k: "resize", cols: 100, rows: 30 });
  for (const part of ["ec", "ho in", "line-", "works\r"]) await send({ k: "input-batch", chunks: [{ encoding: "utf8", data: part }] });
  let text = "", seen = 1;
  const read = async () => { for (; seen < got.length; seen++) { const e = got[seen] as any; expect(e.event).toBe("e2e"); const i = await sess.decrypt<any>("s", { sid: e.sid, seq: e.seq, iv: e.iv, ct: e.ct }); if (i.k === "output") text += Buffer.from(i.data, "base64").toString(); } };
  const end = Date.now() + 15_000;
  while (!text.includes("ECHO INLINE-WORKS") && Date.now() < end) { await read(); await Bun.sleep(30); }
  expect(text).toBe("echo inline-works\rECHO INLINE-WORKS\r");
  expect(sizes.at(-1)).toEqual([100, 30]);
  expect(JSON.stringify(got.slice(1))).not.toContain("inline-works");
  // a second way in is refused, and closes the shell
  await send({ k: "inline" });
  await until(() => got.some((e) => e.event === "error"));
}, 30_000);
