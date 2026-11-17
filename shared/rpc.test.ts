import { describe, expect, test } from "bun:test";
import { refName, relPath, validateRpc } from "./rpc.ts";

describe("relPath", () => {
  test("accepts normal relative paths", () => {
    expect(relPath("src/app.ts")).toBe("src/app.ts");
    expect(relPath("", true)).toBe("");
  });
  test.each(["../x", "a/../b", "/etc/passwd", "C:/Windows", "a\\b", ".git/config", "a/.GIT/x", "a//b", "./a", "a/\0b", "", "x".repeat(1025)])(
    "rejects %p", (p) => expect(relPath(p)).toBeNull());
});

describe("refName", () => {
  test("accepts normal branches", () => { expect(refName("feature/x-1.2")).toBe("feature/x-1.2"); });
  test.each(["-x", "--upload-pack=calc", "a..b", "a b", "a;b", "$(x)", "a/", "x.lock", "a@{1}", "", "a//b"])(
    "rejects %p", (r) => expect(refName(r)).toBeNull());
});

describe("validateRpc", () => {
  const ws = "abcDEF123_-";
  test("unknown methods are rejected (no generic exec)", () => {
    for (const m of ["shell.exec", "exec", "git.raw", "fs.write", "fs.delete", "", undefined, 5]) expect(validateRpc(m, {})).toBeNull();
  });
  test("ws ids are strictly validated", () => {
    expect(validateRpc("git.status", { ws })).toEqual({ ws });
    for (const bad of ["../x", "a b", "", "x".repeat(33), 5, null]) expect(validateRpc("git.status", { ws: bad })).toBeNull();
  });
  test("unknown keys are dropped, not forwarded", () => {
    expect(validateRpc("git.status", { ws, extra: "--exec=calc" })).toEqual({ ws });
  });
  test("git.diff requires hex hash for commit mode and safe paths", () => {
    expect(validateRpc("git.diff", { ws, mode: "commit", commit: "abc1234" })).not.toBeNull();
    expect(validateRpc("git.diff", { ws, mode: "commit", commit: "--output=x" })).toBeNull();
    expect(validateRpc("git.diff", { ws, mode: "commit" })).toBeNull();
    expect(validateRpc("git.diff", { ws, mode: "working", path: "../x" })).toBeNull();
    expect(validateRpc("git.diff", { ws, mode: "weird" })).toBeNull();
  });
  test("stage/unstage bounds", () => {
    expect(validateRpc("git.stage", { ws, paths: [] })).toBeNull();
    expect(validateRpc("git.stage", { ws, paths: ["a", "../b"] })).toBeNull();
    expect(validateRpc("git.stage", { ws, paths: Array(201).fill("a") })).toBeNull();
    expect(validateRpc("git.stage", { ws, paths: ["a/b.ts"] })).not.toBeNull();
  });
  test("clone accepts only credential-free https URLs", () => {
    expect(validateRpc("ws.clone", { url: "https://github.com/o/r.git" })).not.toBeNull();
    for (const u of ["http://x.com/a/b", "git@github.com:o/r.git", "file:///etc", "ssh://x/y", "https://u:p@x.com/a/b", "https://x.com/a b", "https://x.com/$(id)"])
      expect(validateRpc("ws.clone", { url: u })).toBeNull();
  });
  test("commit message limits", () => {
    expect(validateRpc("git.commit", { ws, message: "   " })).toBeNull();
    expect(validateRpc("git.commit", { ws, message: "x".repeat(4001) })).toBeNull();
    expect(validateRpc("git.commit", { ws, message: " ok " })).toEqual({ ws, message: "ok" });
  });
  test("log limits", () => {
    expect(validateRpc("git.log", { ws, limit: 1000 })).toBeNull();
    expect(validateRpc("git.log", { ws, limit: 10, ref: "--all" })).toBeNull();
    expect(validateRpc("git.log", { ws })).toEqual({ ws, limit: 30, skip: 0 });
  });
  test("daemon.update takes only an optional boolean force", () => {
    expect(validateRpc("daemon.update", {})).toEqual({ force: false });
    expect(validateRpc("daemon.update", { force: true })).toEqual({ force: true });
    expect(validateRpc("daemon.update", { force: "yes" })).toBeNull();
    expect(validateRpc("daemon.update", { url: "https://evil.example/x.exe" })).toEqual({ force: false }); // unknown keys are dropped
  });
  test("branch delete / merge take a safe ref name only", () => {
    for (const m of ["git.branch.delete", "git.merge"]) {
      expect(validateRpc(m, { ws, name: "feature/x-1" })).toEqual({ ws, name: "feature/x-1" });
      for (const bad of ["-D", "--abort", "a..b", "a b", "", undefined, 5, "x;rm"]) expect(validateRpc(m, { ws, name: bad })).toBeNull();
    }
  });
  test("git.stash actions", () => {
    expect(validateRpc("git.stash", { ws, action: "push" })).toEqual({ ws, action: "push" });
    for (const a of ["drop", "clear", "--all", "", undefined]) expect(validateRpc("git.stash", { ws, action: a })).toBeNull();
  });
  test("git.grep length", () => {
    expect(validateRpc("git.grep", { ws, q: "a" })).toBeNull();
    expect(validateRpc("git.grep", { ws, q: "x".repeat(101) })).toBeNull();
    expect(validateRpc("git.grep", { ws, q: "ab" + String.fromCharCode(10) + "cd" })).toBeNull();
    expect(validateRpc("git.grep", { ws, q: "needle" })).toEqual({ ws, q: "needle" });
  });
  test("fs.find length", () => {
    expect(validateRpc("fs.find", { ws, q: "" })).toBeNull();
    expect(validateRpc("fs.find", { ws, q: "x".repeat(101) })).toBeNull();
    expect(validateRpc("fs.find", { ws, q: "app" })).not.toBeNull();
  });
});
