import { describe, expect, test } from "bun:test";
import { classify } from "./watch.ts";

describe("watch path classification", () => {
  test("working files are fs, repository state is git, noise is ignored", () => {
    expect(classify("src/app.ts")).toBe("fs");
    expect(classify("src"+String.fromCharCode(92)+"app.ts")).toBe("fs");
    expect(classify(".git/HEAD")).toBe("git");
    expect(classify(".git/refs/heads/main")).toBe("git");
    expect(classify(".git/index")).toBe("git");
    expect(classify(".git/MERGE_HEAD")).toBe("git");
    expect(classify(".git/index.lock")).toBeNull();
    expect(classify(".git/objects/ab/cdef")).toBeNull();
    expect(classify(".git"+String.fromCharCode(92)+"logs"+String.fromCharCode(92)+"HEAD")).toBeNull();
    expect(classify("node_modules/x/y.js")).toBeNull();
    expect(classify("pkg/node_modules/x.js")).toBeNull();
    expect(classify(".gitignore")).toBe("fs");
  });
});
