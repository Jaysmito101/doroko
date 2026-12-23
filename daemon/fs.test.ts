import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const saved = { l: process.env.LOCALAPPDATA, x: process.env.XDG_CONFIG_HOME, h: process.env.HOME, u: process.env.USERPROFILE };
const tmp = mkdtempSync(join(tmpdir(), "doroko-fs-test-"));
const fakeHome = join(tmp, "home");
const dir = join(tmp, "repo");

beforeAll(() => {
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.LOCALAPPDATA = join(tmp, "cfg", "Local");
  process.env.XDG_CONFIG_HOME = join(tmp, "cfg", ".config");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "app.ts"), "export function helloWorld() {\n  return 'Hello';\n}\n");
  writeFileSync(join(dir, "src", "app.test.ts"), "helloWorld();\n");
  writeFileSync(join(dir, "README.md"), "# Demo\nhelloWorld\n");
  writeFileSync(join(dir, ".env"), "SECRET_TOKEN=helloWorld\n");
  writeFileSync(join(dir, "bin.dat"), Buffer.from([0, 1, 2, 3, 104, 101, 108, 108, 111]));
});

afterAll(() => {
  for (const [k, v] of [["LOCALAPPDATA", saved.l], ["XDG_CONFIG_HOME", saved.x], ["HOME", saved.h], ["USERPROFILE", saved.u]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("daemon fs", async () => {
  const { grep } = await import("./search.ts");
  const { deletePath, mkdir, read, renamePath, takeWriteUpload, writeFile, writeUpload } = await import("./fs.ts");

  test("grep searches text files with case/regex/wholeWord/include and skips secrets and binaries", async () => {
    const all = await grep(dir, { q: "hello" });
    expect(all.hits.some((h) => h.path === ".env")).toBe(false);
    expect(all.hits.some((h) => h.path === "bin.dat")).toBe(false);
    expect(all.hits.length).toBe(4);

    const cs = await grep(dir, { q: "Hello", caseSensitive: true });
    expect(cs.hits.map((h) => h.path)).toEqual(["src/app.ts"]);

    const ww = await grep(dir, { q: "hello", wholeWord: true });
    expect(ww.hits.length).toBe(1);
    expect(ww.hits[0]?.path).toBe("src/app.ts");

    const rx = await grep(dir, { q: "function\\s+\\w+", regex: true, include: "src/*.ts, !*.test.ts" });
    expect(rx.hits.length).toBe(1);
    expect(rx.hits[0]?.path).toBe("src/app.ts");
    expect(rx.hits[0]?.col).toBe(7);
  });

  test("writeFile, mkdir, renamePath, deletePath respect secrets and mtime conflicts", () => {
    expect(() => writeFile(dir, ".env", "PWN=1")).toThrow(/secret/);
    expect(() => mkdir(dir, "nested/.env")).toThrow(/secret/);

    const created = writeFile(dir, "src/new.ts", "const a = 1;\n");
    expect(read(dir, "src/new.ts").content).toBe("const a = 1;\n");
    expect(created.mtimeMs).toBeGreaterThan(0);

    expect(() => writeFile(dir, "src/new.ts", "const a = 2;\n", { expectedMtime: created.mtimeMs - 5000 })).toThrow(/changed on disk/);
    const updated = writeFile(dir, "src/new.ts", "const a = 2;\n", { expectedMtime: created.mtimeMs });
    expect(updated.size).toBe(13);

    mkdir(dir, "sub/deep");
    expect(statSync(join(dir, "sub", "deep")).isDirectory()).toBe(true);

    renamePath(dir, "src/new.ts", "sub/deep/moved.ts");
    expect(read(dir, "sub/deep/moved.ts").content).toBe("const a = 2;\n");

    deletePath(dir, "sub");
    expect(() => read(dir, "sub/deep/moved.ts")).toThrow(/no such file/);
  });

  test("chunked upload reassembles UTF-8 payload", () => {
    const raw = Buffer.from("console.log('héllo 🚀');\n", "utf8");
    const b64 = raw.toString("base64");
    const mid = Math.floor(b64.length / 2);
    writeUpload("w1", "0123456789abcdef", 0, 2, b64.slice(0, mid));
    writeUpload("w1", "0123456789abcdef", 1, 2, b64.slice(mid));
    const joined = takeWriteUpload("w1", "0123456789abcdef");
    expect(joined.equals(raw)).toBe(true);
  });
});
