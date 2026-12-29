import { afterEach, describe, expect, test } from "bun:test";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { testRelay } from "../scripts/test-relay.ts";
import { nostrBoard, tryBoard, type Board } from "./board.ts";
import { firstWay, ordered, parseMeet, relayList, relayUrl, type Way } from "./meet.ts";
import { askBehind, Meeting, type Reply } from "./meeting.ts";
import type { Codec } from "./rtcrpc.ts";

const codec: Codec = { deflate: async (b) => new Uint8Array(deflateRawSync(b)), inflate: async (b, max) => new Uint8Array(inflateRawSync(b, { maxOutputLength: max })) };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });
const relays = (n: number) => Array.from({ length: n }, () => { const r = testRelay(); cleanup.push(r.stop); return r; });
const secret = "ab".repeat(32), other = "cd".repeat(32);
const boards = (rs: { url: string }[]): Board[] => rs.map((r) => nostrBoard(r.url));
const meeting = (rs: { url: string }[], more: Partial<ConstructorParameters<typeof Meeting>[0]> = {}) => { const m = new Meeting({ secret, boards: boards(rs), codec, ...more }); cleanup.push(() => m.close()); return m; };
const device = (rs: { url: string }[], answer: (m: string, p: any) => Promise<Reply> | Reply, more = {}) => meeting(rs, { self: "dev1", answer: async (m, p) => answer(m, p), ...more });
const ready = async (r: ReturnType<typeof testRelay>, n = 3) => { for (let i = 0; i < 100 && r.labels().length < n; i++) await Bun.sleep(10); };

describe("meeting through relays", () => {
  test("a question reaches the device once and the answer comes back, over several relays", async () => {
    const rs = relays(3); let runs = 0;
    device(rs, (m, p) => { runs++; return { ok: true, result: { m, got: p.x } }; });
    await Promise.all(rs.map((r) => ready(r)));
    const r = await meeting(rs).ask("dev1", "e2e.open", { x: "y".repeat(30_000) }, 5000);
    expect(r.value).toEqual({ m: "e2e.open", got: "y".repeat(30_000) } as any);
    expect(rs.map((x) => x.url)).toContain((r.via as any).url);
    await Bun.sleep(100);
    expect(runs).toBe(1);
  });
  test("the relay sees nothing it could use: no names, no words, no key or label twice in a row", async () => {
    const [r] = relays(1); device([r!], () => ({ ok: true, result: "plain answer" })); await ready(r!);
    const me = meeting([r!]); await me.ask("dev1", "e2e.open", { hello: "words" }, 5000); await me.ask("dev1", "e2e.open", { hello: "words" }, 5000);
    const all = JSON.stringify(r!.seen);
    for (const w of ["dev1", "e2e.open", "hello", "plain", secret]) expect(all).not.toContain(w);
    expect(new Set(r!.seen.map((s) => s.pubkey)).size).toBe(4);
    expect(new Set(r!.seen.map((s) => s.content.length)).size).toBe(1); // padded alike
    const [q1, a1, q2, a2] = r!.seen; expect(q1!.label).toBe(q2!.label); expect(a1!.label).not.toBe(a2!.label);
  });
  test("labels change with the hour and with the device; a clock an hour off still works, one far off does not", async () => {
    const [r] = relays(1), at = Date.now(); let runs = 0;
    const d = device([r!], () => { runs++; return { ok: true }; }); await ready(r!);
    expect(new Set([d.label("dev1", 5), d.label("dev1", 6), d.label("dev2", 5)]).size).toBe(3);
    await meeting([r!], { now: () => at + 55 * 60_000 }).ask("dev1", "x", {}, 3000);
    expect(meeting([r!], { now: () => at + 5 * 3600_000 }).ask("dev1", "x", {}, 700)).rejects.toThrow("did not answer");
    await Bun.sleep(800); expect(runs).toBe(1);
  });
  test("without the secret nothing gets through, and a removed browser's old one is worth nothing", async () => {
    const [r] = relays(1); let runs = 0; device([r!], () => { runs++; return { ok: true }; }); await ready(r!);
    expect(meeting([r!], { secret: other }).ask("dev1", "x", {}, 700)).rejects.toThrow("did not answer");
    // even with the right label, a note sealed with another key is ignored
    const d = meeting([r!]), b = nostrBoard(r!.url); cleanup.push(() => b.close());
    await b.post(d.label("dev1"), btoa("z".repeat(3000))); await b.post(d.label("dev1"), "not base64 at all!");
    await Bun.sleep(800); expect(runs).toBe(0);
  });
  test("a device can be found under other secrets as well, from when it says so until it stops; also on relays it used before", async () => {
    const [r, old] = relays(2), pair = "12".repeat(32), d = device([r!, old!], () => ({ ok: true, result: "here" })); await ready(r!); await ready(old!);
    const late = meeting([r!], { secret: other });
    await expect(late.ask("dev1", "x", {}, 500, pair)).rejects.toThrow("did not answer");
    d.also([pair]); await ready(r!, 6); await ready(old!, 6);
    expect((await late.ask<string>("dev1", "x", {}, 3000, pair)).value).toBe("here");
    await expect(late.ask("dev1", "x", {}, 500)).rejects.toThrow("did not answer"); // its own is still worth nothing
    expect((await meeting([r!]).ask<string>("dev1", "x", {}, 3000)).value).toBe("here");
    // whoever asks uses another relay by now
    const [elsewhere] = relays(1), far = meeting([elsewhere!], { secret: other });
    expect((await askBehind<string>(far, [elsewhere!.url], { secret: pair, relays: [old!.url] }, codec, "dev1", "x", {}, 3000)).value).toBe("here");
    d.also([]); for (let i = 0; i < 100 && r!.labels().length > 3; i++) await Bun.sleep(10);
    await expect(late.ask("dev1", "x", {}, 500, pair)).rejects.toThrow("did not answer");
  }, 15_000);
  test("a note replayed or doubled by a relay is acted on once; an altered one not at all", async () => {
    const [r] = relays(1); let runs = 0; device([r!], () => { runs++; return { ok: true }; }); await ready(r!);
    r!.mode = "twice"; const me = meeting([r!]); await me.ask("dev1", "x", {}, 3000);
    const note = r!.seen[0]!, b = nostrBoard(r!.url); cleanup.push(() => b.close());
    await b.post(note.label, note.content); await Bun.sleep(100);
    expect(runs).toBe(1);
    r!.mode = "garble"; expect(me.ask("dev1", "x", {}, 500)).rejects.toThrow("did not answer"); await Bun.sleep(600);
    expect(runs).toBe(1);
  });
  test("relays that are down, drop everything or refuse do not matter while one works", async () => {
    const [a, b, c, d] = relays(4); a!.stop(); b!.mode = "drop"; c!.mode = "refuse";
    const rs = [a!, b!, c!, d!]; device(rs, () => ({ ok: true, result: 1 })); await ready(d!);
    const me = meeting(rs), r = await me.ask("dev1", "x", {}, 4000);
    expect(r).toEqual({ value: 1, via: { by: "relay", url: d!.url } } as any);
    expect(me.usable).toBe(true);
  });
  test("with every relay down it says so well before the time is up; a device's refusal is passed on", async () => {
    const rs = relays(2); for (const r of rs) r.stop();
    const at = Date.now(); await expect(meeting(rs).ask("dev1", "x", {}, 20_000)).rejects.toThrow("no relay could be reached"); expect(Date.now() - at).toBeLessThan(8000);
    const [r] = relays(1); device([r!], () => ({ ok: false, error: "not you" })); await ready(r!);
    await expect(meeting([r!]).ask("dev1", "x", {}, 3000)).rejects.toThrow("not you");
  });
  test("a device comes back to a relay that dropped it, and a lost answer is asked for again", async () => {
    const [r] = relays(1); let runs = 0; const d = device([r!], () => { runs++; return { ok: true, result: runs }; }); await ready(r!);
    r!.kick(); await Bun.sleep(100); expect(r!.connections()).toBe(0);
    for (let i = 0; i < 300 && r!.labels().length < 3; i++) await Bun.sleep(10);
    r!.mode = "drop"; setTimeout(() => { r!.mode = "ok"; }, 1000);
    expect((await meeting([r!]).ask<number>("dev1", "x", {}, 8000)).value).toBe(1); // the second try got through
    expect(d.status()[0]!.state).toBe("open");
  }, 15_000);
  test("a relay can be tried, and a dead one says why", async () => {
    const [r, gone] = relays(2), b = nostrBoard(r!.url); cleanup.push(() => b.close());
    expect(await tryBoard(b)).toBeLessThan(2000);
    gone!.stop(); const x = nostrBoard(gone!.url); cleanup.push(() => x.close());
    await expect(tryBoard(x)).rejects.toThrow("could not connect");
  });
});

describe("ways to meet", () => {
  const way = (by: "server" | "relay", ms: number, fail?: string): Way<string> => async () => { await Bun.sleep(ms); if (fail) throw new Error(fail); return { value: by, via: by === "server" ? { by } : { by, url: "x" } }; };
  test("the first is used alone when it is quick; a slow or failed one is joined by the next", async () => {
    let second = 0; const spy: Way<string> = () => { second++; return way("server", 1)(); };
    expect((await firstWay([way("relay", 5), spy], { hedgeMs: 100 })).value).toBe("relay"); expect(second).toBe(0);
    expect((await firstWay([way("relay", 300), spy], { hedgeMs: 20 })).value).toBe("server");
    expect((await firstWay([way("relay", 1, "down"), spy], { hedgeMs: 5000 })).value).toBe("server");
    expect((await firstWay([way("relay", 60), way("server", 1, "offline")], { hedgeMs: 10 })).value).toBe("relay"); // the server not knowing it does not end the wait
  });
  test("it fails once all failed, or at once with the other end's own answer", async () => {
    await expect(firstWay([way("relay", 1, "a"), way("server", 1, "b")])).rejects.toThrow("b");
    await expect(firstWay([way("relay", 1, "refused"), way("server", 1)], { final: (e) => (e as Error).message === "refused" })).rejects.toThrow("refused");
    await expect(firstWay([])).rejects.toThrow("no way");
  });
  test("the owner's order", async () => {
    const d = way("server", 0), r = way("relay", 0), s = way("server", 0);
    expect(ordered("relays", { device: [d], relay: r, server: s })).toEqual([d, r, s]);
    expect(ordered("server", { device: [d], relay: r, server: s })).toEqual([d, s, r]);
    expect(ordered("off", { relay: r, server: s, behind: d })).toEqual([s]);
    expect(ordered("server", { relay: r, server: s, behind: d })).toEqual([s, r, d]);
  });
  test("relay addresses: encrypted, plain, each once", () => {
    expect(relayUrl(" wss://Relay.Example.com/ ")).toBe("wss://relay.example.com");
    expect(relayUrl("wss://relay.example.com/path")).toBe("wss://relay.example.com/path");
    for (const bad of ["ws://relay.example.com", "https://x.y", "wss://u:p@x.y", "wss://x.y/?k=1", "wss://x.y/#a", "nonsense", "wss://x y", 5]) expect(relayUrl(bad)).toBeNull();
    expect(relayList(["wss://a.b", "wss://a.b/"])).toEqual(["wss://a.b"]);
    expect(relayList(Array(7).fill("wss://a.b"))).toBeNull();
    expect(parseMeet({ mode: "relays", relays: [], secret, seq: 0, extra: 1 })).toEqual({ mode: "relays", relays: [], secret, seq: 0 });
    for (const bad of [null, { mode: "x", relays: [], secret, seq: 0 }, { mode: "off", relays: [], secret: "ab", seq: 0 }]) expect(parseMeet(bad)).toBeNull();
  });
});
