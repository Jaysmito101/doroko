import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { respondFile } from "../server/http.ts";
import { downloadTo } from "./download.ts";

const dir = mkdtempSync(join(tmpdir(), "doroko-dl-")), src = join(dir, "src"), out = join(dir, "out"), SIZE = 1_000_003;
const data = crypto.getRandomValues(new Uint8Array(65_536)), file = new Uint8Array(SIZE).map((_, i) => data[i % 65_536]! ^ (i >> 16));
writeFileSync(src, file);
const same = () => Buffer.compare(readFileSync(out), Buffer.from(file)) === 0;
const servers: { stop: (now?: boolean) => unknown }[] = [];
afterAll(() => { for (const s of servers) s.stop(true); rmSync(dir, { recursive: true, force: true }); });
/** `how` answers the n-th request for bytes from..to (inclusive), or leaves it to the normal answer. */
function serve(how: (n: number, from: number, to: number) => Response | undefined = () => undefined) {
  const asked: number[] = [];
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? ""), from = Number(m?.[1] ?? 0), to = Number(m?.[2] ?? SIZE - 1);
    asked.push(from);
    return how(asked.length, from, to) ?? respondFile(req, src); // as the real server answers
  } });
  servers.push(s);
  return { url: `http://127.0.0.1:${s.port}/`, asked };
}
const part = (from: number, to: number, body: BodyInit) => new Response(body, { status: 206, headers: { "Content-Range": `bytes ${from}-${to}/${SIZE}` } });
const fast = { size: SIZE, piece: 300_000, waitMs: 1 };

test("a file arrives whole, in pieces, with its progress", async () => {
  const s = serve(), said: string[] = [];
  expect(await downloadTo(s.url, out, { ...fast, log: (m) => said.push(m) })).toBe(SIZE);
  expect(same()).toBe(true); expect(s.asked.sort((a, b) => a - b)).toEqual([0, 300_000, 600_000, 900_000]);
  expect(said).toEqual([20, 40, 60, 80, 100].map((n) => `downloaded ${n}%`));
});

test("a piece that is cut off or refused for now continues from where it was", async () => {
  const s = serve((n, from, to) => n === 1 ? part(from, to, new ReadableStream({ async start(c) { c.enqueue(file.slice(from, from + 50_000)); await Bun.sleep(30); c.close(); } })) : n === 2 ? new Response("slow down", { status: 429 }) : undefined);
  expect(await downloadTo(s.url, out, fast)).toBe(SIZE);
  expect(same()).toBe(true); expect(s.asked).toContain(50_000);
});

test("a crawling connection is replaced, but not forever", async () => {
  const crawl = (from: number, to: number) => part(from, to, new ReadableStream({ async pull(c) { c.enqueue(file.slice(from, ++from)); if (from > to) c.close(); await Bun.sleep(20); } }));
  const s = serve((n, from, to) => n <= 2 ? crawl(from, to) : undefined);
  expect(await downloadTo(s.url, out, { ...fast, slowMs: 200, slowRate: 100_000 })).toBe(SIZE);
  expect(same()).toBe(true);
  const slow = serve((_, from, to) => crawl(from, to));
  await expect(downloadTo(slow.url, out, { ...fast, slowMs: 50, slowRate: 100_000, swaps: 4, totalMs: 1500 })).rejects.toThrow("took too long");
  expect(slow.asked.length).toBe(3 + 4); expect(existsSync(out)).toBe(false);
});

test("a dead, missing or changed file gives up and leaves nothing behind", async () => {
  await expect(downloadTo(serve(() => new Response("no", { status: 503 })).url, out, { ...fast, tries: 3 })).rejects.toThrow("503");
  const gone = serve(() => new Response("no", { status: 404 }));
  await expect(downloadTo(gone.url, out, fast)).rejects.toThrow("404"); expect(gone.asked.length).toBeLessThanOrEqual(3);
  await expect(downloadTo(serve().url, out, { ...fast, size: SIZE + 5 })).rejects.toThrow();
  await expect(downloadTo(serve((_, from, to) => part(from, to, new ReadableStream({ pull: () => new Promise(() => {}) }))).url, out, { ...fast, stallMs: 60, tries: 2 })).rejects.toThrow("stalled");
  expect(existsSync(out)).toBe(false);
});

test("the server sends exactly the part that was asked for", async () => {
  const { url } = serve(), ask = async (range?: string) => { const r = await fetch(url, range ? { headers: { range } } : {}); return [r.status, r.headers.get("content-range"), (await r.arrayBuffer()).byteLength]; };
  expect(await ask()).toEqual([200, null, SIZE]);
  expect(await ask("bytes=5-9")).toEqual([206, `bytes 5-9/${SIZE}`, 5]);
  expect(await ask("bytes=1000000-")).toEqual([206, `bytes 1000000-1000002/${SIZE}`, 3]);
  expect(await ask("bytes=0-99999999")).toEqual([206, `bytes 0-1000002/${SIZE}`, SIZE]);
  expect(await ask(`bytes=${SIZE}-`)).toEqual([416, `bytes */${SIZE}`, 0]);
  for (const odd of ["bytes=9-5", "bytes=-5", "bytes=0-1,4-5", "lines=1-2"]) expect((await ask(odd))[0]).toBe(200);
});

test("a server that cannot send parts still works", async () => {
  expect(await downloadTo(serve(() => new Response(file)).url, out, fast)).toBe(SIZE);
  expect(same()).toBe(true);
});
