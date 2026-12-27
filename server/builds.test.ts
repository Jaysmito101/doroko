import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { hasBuild, packBuild, packedSize, plainBuilds, readBuild } from "./builds.ts";
import { respondFile } from "./http.ts";

const dir = mkdtempSync(join(tmpdir(), "doroko-builds-")), F = "doroko-daemon-linux-x64", raw = Buffer.from("program ".repeat(50_000));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a build is kept packed, read back the same, and a newer plain one wins", () => {
  writeFileSync(join(dir, F), raw);
  expect(packedSize(dir, F)).toBe(0);
  const { from, to } = packBuild(dir, F);
  expect(from).toBe(raw.length); expect(to).toBeLessThan(from / 10); expect(packedSize(dir, F)).toBe(to);
  expect(existsSync(join(dir, F))).toBe(false); expect(hasBuild(dir, F)).toBe(true); expect(readBuild(dir, F).equals(raw)).toBe(true);
  writeFileSync(join(dir, F), "newer"); expect(readBuild(dir, F).toString()).toBe("newer"); expect(packedSize(dir, F)).toBe(0); rmSync(join(dir, F));
});

test("an older daemon still gets the plain program, unpacked for it and removed again", async () => {
  const cache = join(dir, "cache"); mkdirSync(cache); writeFileSync(join(cache, F), "from an earlier run");
  const plain = plainBuilds(dir, cache, 60), f = plain(F);
  expect(readFileSync(f).equals(raw)).toBe(true); expect(plain(F)).toBe(f);
  const part = respondFile(new Request("http://x/", { headers: { range: "bytes=8-14" } }), f);
  expect(part.status).toBe(206); expect(await part.text()).toBe("program");
  await Bun.sleep(200); expect(existsSync(f)).toBe(false);
  expect(readFileSync(plain(F)).equals(raw)).toBe(true);
});

test("the daemon unpacks what it fetched, never beyond the signed size, and copes with a server without packed builds", async () => {
  const { fetchBuild } = await import("../daemon/update.ts"), out = join(dir, "out"), asked: string[] = [], said: string[] = [];
  let gz: Buffer = readFileSync(join(dir, F + ".gz"));
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) { const p = new URL(req.url).pathname; asked.push(p); const f = join(dir, "sent"); writeFileSync(f, p.endsWith(".gz") ? gz : raw); return respondFile(req, f); } });
  const get = (packed: unknown) => fetchBuild(`http://127.0.0.1:${s.port}/dl/x`, out, raw.length, packed, (m) => said.push(m), "x");
  try {
    await get(gz.length); expect(readFileSync(out).equals(raw)).toBe(true); expect(asked).toEqual(["/dl/x.gz"]); expect(existsSync(out + ".gz")).toBe(false); expect(said[0]).toContain("unpacked");
    rmSync(out);
    for (const bad of [gzipSync(Buffer.concat([raw, raw])), Buffer.from("not packed at all")]) { gz = bad; await expect(get(bad.length)).rejects.toThrow("could not be unpacked"); expect(existsSync(out)).toBe(false); expect(existsSync(out + ".gz")).toBe(false); }
    for (const none of [undefined, 0, -1, "5", raw.length + 1]) { asked.length = 0; await get(none); expect(asked.every((p) => p === "/dl/x")).toBe(true); expect(readFileSync(out).equals(raw)).toBe(true); }
  } finally { s.stop(true); }
});
