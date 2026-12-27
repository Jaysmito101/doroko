import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

test("nothing the daemon is built from uses import.meta beyond import.meta.main: the release build (--bytecode) crashes on it without saying why", () => {
  const root = join(import.meta.dir, ".."), found: string[] = [];
  for (const dir of ["daemon", "shared"]) for (const f of new Glob("**/*.ts").scanSync(join(root, dir)))
    if (!f.endsWith(".test.ts") && /import\.meta\b(?!\.main\b)/.test(readFileSync(join(root, dir, f), "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, ""))) found.push(`${dir}/${f}`);
  expect(found).toEqual([]);
});
