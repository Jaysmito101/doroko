import { describe, expect, test } from "bun:test";
import { refName, relPath, validateRpc } from "./rpc.ts";
import { initiateKeyExchange } from "./pqc.ts";
import { validDataChannelSdp } from "./protocol.ts";
import { validPeerOp } from "./peerops.ts";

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
  test("participation can publish a chat message, without changing jobs and explicit steering", () => {
    const input = { ws, agent: "codex", prompt: "Check this", participate: true };
    expect(validateRpc("chat.send", input)).toMatchObject(input);
    expect(validateRpc("chat.send", { ...input, thread: "2".repeat(16), steer: true })).toBeNull();
    expect(validateRpc("chat.send", { ...input, job: "2".repeat(16) })).toBeNull();
  });
  test("live work updates carry bounded conversation data", () => {
    const base = { op: "desk" as const, persona: "1".repeat(16) };
    expect(validPeerOp({ ...base, q: "consider", heard: "Person: are you here?" })).toBeNull(); // agents read in their own session
    const updates = { ...base, q: "updates" as const, job: "2".repeat(16), thread: "3".repeat(16), after: 0 };
    expect(validPeerOp(updates)).toEqual(updates);
    expect(validPeerOp({ ...updates, after: -1 })).toBeNull();
  });
  test("unknown methods are rejected (no generic exec)", () => {
    for (const m of ["shell.exec", "exec", "git.raw", "fs.chown", "fs.chmod", "", undefined, 5]) expect(validateRpc(m, {})).toBeNull();
  });
  test("ws ids are strictly validated", () => {
    expect(validateRpc("git.status", { ws })).toEqual({ ws });
    for (const bad of ["../x", "a b", "", "x".repeat(33), 5, null]) expect(validateRpc("git.status", { ws: bad })).toBeNull();
  });
  test("unknown keys are dropped, not forwarded", () => {
    expect(validateRpc("git.status", { ws, extra: "--exec=calc" })).toEqual({ ws });
  });
  test("agent usage accepts an optional CLI and refresh flag", () => {
    expect(validateRpc("agents.usage", {})).toEqual({});
    expect(validateRpc("agents.usage", { agent: "codex", refresh: true })).toEqual({ agent: "codex", refresh: true });
    expect(validateRpc("agents.usage", { agent: "unknown" })).toBeNull();
    expect(validateRpc("agents.usage", { refresh: "true" })).toBeNull();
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
  test("daemon.update takes a boolean force, and the id of a command waiting in a terminal", () => {
    expect(validateRpc("daemon.update", {})).toEqual({ force: false });
    expect(validateRpc("daemon.update", { force: true })).toEqual({ force: true });
    expect(validateRpc("daemon.update", { force: "yes" })).toBeNull();
    expect(validateRpc("daemon.update", { url: "https://evil.example/x.exe" })).toEqual({ force: false }); // unknown keys are dropped
    const cliRequest = crypto.randomUUID();
    expect(validateRpc("daemon.update", { cliRequest })).toEqual({ force: false, cliRequest });
    expect(validateRpc("daemon.update", { cliRequest: "../../x" })).toBeNull();
    expect(validateRpc("daemon.updateRequest", { extra: 1 })).toEqual({});
  });
  test("branch delete / merge take a safe ref name only", () => {
    expect(validateRpc("git.branch.delete", { ws, name: "feature/x-1" })).toEqual({ ws, name: "feature/x-1" });
    expect(validateRpc("git.merge", { ws, name: "feature/x-1" })).toEqual({ ws, name: "feature/x-1", mode: "ff-only" });
    for (const m of ["git.branch.delete", "git.merge"])
      for (const bad of ["-D", "--abort", "a..b", "a b", "", undefined, 5, "x;rm"]) expect(validateRpc(m, { ws, name: bad })).toBeNull();
  });
  test("merge and pull strategies are a closed set", () => {
    expect(validateRpc("git.merge", { ws, name: "b", mode: "merge" })).toEqual({ ws, name: "b", mode: "merge" });
    expect(validateRpc("git.merge", { ws, name: "b", mode: "rebase" })).toBeNull();
    expect(validateRpc("git.pull", { ws })).toEqual({ ws, mode: "ff-only" });
    expect(validateRpc("git.pull", { ws, mode: "merge" })).toEqual({ ws, mode: "merge" });
    expect(validateRpc("git.pull", { ws, mode: "--force" })).toBeNull();
  });
  test("commit can amend; a message is optional only when amending", () => {
    expect(validateRpc("git.commit", { ws, message: "x" })).toEqual({ ws, message: "x" });
    expect(validateRpc("git.commit", { ws, message: "x", amend: true })).toEqual({ ws, message: "x", amend: true });
    expect(validateRpc("git.commit", { ws, amend: true })).toEqual({ ws, message: "", amend: true });
    expect(validateRpc("git.commit", { ws })).toBeNull();
    expect(validateRpc("git.commit", { ws, message: "x", amend: "yes" })).toBeNull();
  });
  test("undo / abort / continue / revert / cherry-pick / show", () => {
    for (const m of ["git.undo", "git.op.abort"]) { expect(validateRpc(m, { ws })).toEqual({ ws }); expect(validateRpc(m, {})).toBeNull(); }
    expect(validateRpc("git.op.continue", { ws })).toEqual({ ws });
    expect(validateRpc("git.op.continue", { ws, message: "  merge it " })).toEqual({ ws, message: "merge it" });
    expect(validateRpc("git.op.continue", { ws, message: "x".repeat(4001) })).toBeNull();
    for (const m of ["git.revert", "git.cherrypick", "git.show"]) {
      expect(validateRpc(m, { ws, commit: "abc1234" })).toEqual({ ws, commit: "abc1234" });
      for (const bad of ["--abort", "HEAD", "main", "xyz", "", undefined, "abc123"]) expect(validateRpc(m, { ws, commit: bad })).toBeNull();
    }
  });
  test("stash: list/apply/drop need the right parameters", () => {
    expect(validateRpc("git.stash", { ws, action: "list" })).toEqual({ ws, action: "list" });
    expect(validateRpc("git.stash", { ws, action: "push", message: " wip " })).toEqual({ ws, action: "push", message: "wip" });
    expect(validateRpc("git.stash", { ws, action: "apply", index: 2 })).toEqual({ ws, action: "apply", index: 2 });
    expect(validateRpc("git.stash", { ws, action: "drop", index: 0 })).toEqual({ ws, action: "drop", index: 0 });
    expect(validateRpc("git.stash", { ws, action: "drop" })).toBeNull();          // dropping needs an explicit stash
    expect(validateRpc("git.stash", { ws, action: "apply", index: 100 })).toBeNull();
    expect(validateRpc("git.stash", { ws, action: "apply", index: "0; rm" })).toBeNull();
    expect(validateRpc("git.stash", { ws, action: "push", message: "a" + String.fromCharCode(10) + "b" })).toBeNull();
    expect(validateRpc("git.stash", { ws, action: "clear" })).toBeNull();
  });
  test("tags", () => {
    expect(validateRpc("git.tag.list", { ws })).toEqual({ ws });
    expect(validateRpc("git.tag.create", { ws, name: "v1.0", message: "release", commit: "abc1234" })).toEqual({ ws, name: "v1.0", commit: "abc1234", message: "release" });
    expect(validateRpc("git.tag.create", { ws, name: "-d" })).toBeNull();
    expect(validateRpc("git.tag.create", { ws, name: "v1", commit: "--all" })).toBeNull();
    expect(validateRpc("git.tag.delete", { ws, name: "v1" })).toEqual({ ws, name: "v1" });
    expect(validateRpc("git.tag.delete", { ws, name: "--force" })).toBeNull();
  });
  test("conflict resolution accepts sides only, never content", () => {
    expect(validateRpc("git.conflicts", { ws, path: "src/a.ts" })).toEqual({ ws, path: "src/a.ts" });
    expect(validateRpc("git.conflicts", { ws, path: "../x" })).toBeNull();
    expect(validateRpc("git.resolve", { ws, path: "a.ts", mode: "ours" })).toEqual({ ws, path: "a.ts", mode: "ours" });
    expect(validateRpc("git.resolve", { ws, path: "a.ts", mode: "theirs" })).toEqual({ ws, path: "a.ts", mode: "theirs" });
    expect(validateRpc("git.resolve", { ws, path: "a.ts", mode: "both" })).toBeNull();
    expect(validateRpc("git.resolve", { ws, path: "a.ts", choices: ["ours", "both", "theirs"] })).toEqual({ ws, path: "a.ts", choices: ["ours", "both", "theirs"] });
    expect(validateRpc("git.resolve", { ws, path: "a.ts", choices: ["ours", "my own text"] })).toBeNull();
    expect(validateRpc("git.resolve", { ws, path: "a.ts", choices: [] })).toBeNull();
    expect(validateRpc("git.resolve", { ws, path: "a.ts" })).toBeNull();
    expect(validateRpc("git.resolve", { ws, path: "a.ts", content: "rm -rf" })).toBeNull(); // no way to supply file content
    expect(validateRpc("git.resolve", { ws, path: ".git/config", mode: "ours" })).toBeNull();
  });
  test("checkout can detach; log can take a file path; fs.raw takes a safe path", () => {
    expect(validateRpc("git.checkout", { ws, branch: "abc1234", detach: true })).toEqual({ ws, branch: "abc1234", detach: true });
    expect(validateRpc("git.checkout", { ws, branch: "main", detach: "x" })).toBeNull();
    expect(validateRpc("git.log", { ws, path: "src/a.ts" })).toEqual({ ws, limit: 30, skip: 0, path: "src/a.ts" });
    expect(validateRpc("git.log", { ws, path: "../a" })).toBeNull();
    expect(validateRpc("fs.raw", { ws, path: "img/logo.png" })).toEqual({ ws, path: "img/logo.png" });
    expect(validateRpc("fs.raw", { ws, path: "/etc/passwd" })).toBeNull();
  });
  test("git.stash actions", () => {
    expect(validateRpc("git.stash", { ws, action: "push" })).toEqual({ ws, action: "push" });
    for (const a of ["drop", "clear", "--all", "", undefined]) expect(validateRpc("git.stash", { ws, action: a })).toBeNull(); // drop only with an explicit index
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
  test("fs.grep and fs write/mkdir/rename/delete validation", () => {
    expect(validateRpc("fs.caps", { ws })).toEqual({ ws });
    expect(validateRpc("fs.grep", { ws, q: "foo", caseSensitive: true, regex: true, wholeWord: true, include: "web/*.tsx" })).toEqual({
      ws, q: "foo", caseSensitive: true, regex: true, wholeWord: true, include: "web/*.tsx",
    });
    expect(validateRpc("fs.grep", { ws, q: "" })).toBeNull();
    expect(validateRpc("fs.grep", { ws, q: "a", limit: 100, after: { path: "src/a.ts", line: 4, x: 1 } })).toEqual({ ws, q: "a", limit: 100, after: { path: "src/a.ts", line: 4 } });
    for (const bad of [{ limit: 0 }, { limit: 201 }, { limit: "5" }, { after: null }, { after: "a" }, { after: { path: "../a", line: 1 } }, { after: { path: "a", line: -1 } }, { after: { path: "a" } }])
      expect(validateRpc("fs.grep", { ws, q: "a", ...bad })).toBeNull();
    expect(validateRpc("fs.find", { ws, q: "a", offset: 100, limit: 50 })).toEqual({ ws, q: "a", offset: 100, limit: 50 });
    for (const bad of [{ offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 500 }]) expect(validateRpc("fs.find", { ws, q: "a", ...bad })).toBeNull();
    expect(validateRpc("fs.grep", { ws, q: "foo", include: "../secret" })).toBeNull();
    expect(validateRpc("fs.write", { ws, path: "src/a.ts", content: "hello" })).toEqual({ ws, path: "src/a.ts", content: "hello" });
    expect(validateRpc("fs.write", { ws, path: "src/a.ts", upload: "0123456789abcdef", expectedMtime: 123 })).toEqual({ ws, path: "src/a.ts", upload: "0123456789abcdef", expectedMtime: 123 });
    expect(validateRpc("fs.write", { ws, path: "../a.ts", content: "x" })).toBeNull();
    expect(validateRpc("fs.write", { ws, path: ".git/hooks/pre-commit", content: "x" })).toBeNull();
    expect(validateRpc("fs.write", { ws, path: "a.ts", content: "x", upload: "0123456789abcdef" })).toBeNull();
    expect(validateRpc("fs.write", { ws, path: "a.ts", content: "x".repeat(8193) })).toBeNull();
    expect(validateRpc("fs.mkdir", { ws, path: "src/newdir" })).toEqual({ ws, path: "src/newdir" });
    expect(validateRpc("fs.rename", { ws, from: "a.ts", to: "b.ts" })).toEqual({ ws, from: "a.ts", to: "b.ts" });
    expect(validateRpc("fs.rename", { ws, from: "a.ts", to: "a.ts" })).toBeNull();
    expect(validateRpc("fs.delete", { ws, path: "a.ts" })).toEqual({ ws, path: "a.ts" });
    expect(validateRpc("fs.delete", { ws, path: "" })).toBeNull();
  });
});

describe("net.speed", () => {
  test("a bounded size each way; an upload carries exactly that many characters", () => {
    expect(validateRpc("net.speed", { dir: "down", bytes: 65536 })).toEqual({ dir: "down", bytes: 65536 });
    expect(validateRpc("net.speed", { dir: "up", bytes: 2048, data: "0".repeat(2048) })).toEqual({ dir: "up", bytes: 2048, data: "0".repeat(2048) });
    for (const bad of [{ dir: "down", bytes: 10 }, { dir: "down", bytes: 9 * 1024 * 1024 }, { dir: "up", bytes: 2048, data: "0" }, { dir: "sideways", bytes: 2048 }, { dir: "down", bytes: 1500.5 }])
      expect(validateRpc("net.speed", bad)).toBeNull();
  });
});

describe("commit-addressed and image-addressed git calls stay distinct", () => {
  const ws = "abcDEF123_-", h = "abcdef1234567";
  test("revert, cherry-pick and show take a commit hash, and nothing else", () => {
    for (const m of ["git.revert", "git.cherrypick", "git.show"]) {
      expect(validateRpc(m, { ws, commit: h })).toEqual({ ws, commit: h });
      expect(validateRpc(m, { ws, commit: "not-a-hash" })).toBeNull();
      expect(validateRpc(m, { ws, path: "a.png", rev: "HEAD" })).toBeNull(); // another method's parameters do not satisfy it
    }
  });
  test("git.blob takes a path and HEAD or index, and nothing else", () => {
    expect(validateRpc("git.blob", { ws, path: "img/a.png", rev: "HEAD" })).toEqual({ ws, path: "img/a.png", rev: "HEAD" });
    expect(validateRpc("git.blob", { ws, path: "img/a.png", rev: "index" })).toEqual({ ws, path: "img/a.png", rev: "index" });
    expect(validateRpc("git.blob", { ws, path: "img/a.png", rev: h })).toEqual({ ws, path: "img/a.png", rev: h });
    expect(validateRpc("git.blob", { ws, path: "img/a.png", rev: h + "^" })).toEqual({ ws, path: "img/a.png", rev: h + "^" });
    for (const bad of ["HEAD~1", "HEAD^", h + "^^", h + "~2", h + ":x", "abc12", "--output=x", "main", h + " ", "refs/heads/x"]) expect(validateRpc("git.blob", { ws, path: "img/a.png", rev: bad })).toBeNull();
    expect(validateRpc("git.blob", { ws, path: "img/a.png", rev: "HEAD:../x" })).toBeNull();
    expect(validateRpc("git.blob", { ws, path: "../a.png", rev: "HEAD" })).toBeNull();
    expect(validateRpc("git.blob", { ws, commit: h })).toBeNull();
  });
});

describe("workspace.git.maintain", () => {
  test("only prune and gc, on a valid workspace", () => {
    expect(validateRpc("workspace.git.maintain", { ws: "w1", action: "prune" })).toEqual({ ws: "w1", action: "prune" });
    expect(validateRpc("workspace.git.maintain", { ws: "w1", action: "gc", extra: "--aggressive" })).toEqual({ ws: "w1", action: "gc" });
    for (const action of ["gc --prune=now", "reflog", "", undefined, "prune;rm"]) expect(validateRpc("workspace.git.maintain", { ws: "w1", action })).toBeNull();
    expect(validateRpc("workspace.git.maintain", { ws: "../x", action: "gc" })).toBeNull();
  });
});

describe("chat.media", () => {
  const id = "0123456789abcdef";
  test("accepts hex16 id with optional integer offset and rejects malformed params", () => {
    expect(validateRpc("chat.media", { id })).toEqual({ id });
    expect(validateRpc("chat.media", { id, offset: 0 })).toEqual({ id, offset: 0 });
    expect(validateRpc("chat.media", { id, offset: 1024 })).toEqual({ id, offset: 1024 });
    expect(validateRpc("chat.media", { id: "bad" })).toBeNull();
    expect(validateRpc("chat.media", { id, offset: -1 })).toBeNull();
    expect(validateRpc("chat.media", { id, offset: 1.5 })).toBeNull();
    expect(validateRpc("chat.media", { id, offset: "0" })).toBeNull();
  });
});

describe("remote P2P and workspace RPC validation", () => {
  const dcSdp = [
    "v=0",
    "o=- 1 1 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    "a=ice-ufrag:abcd",
    "a=ice-pwd:abcdefghijklmnopqrstuvwx",
    "a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF",
    "a=setup:actpass",
    "",
  ].join("\r\n");

  test("validDataChannelSdp allows SCTP datachannel SDP and rejects media or malformed SDPs", () => {
    expect(validDataChannelSdp(dcSdp)).toBe(true);
    expect(validateRpc("remote.p2p", { sdp: dcSdp })).toEqual({ sdp: dcSdp });
    expect(validDataChannelSdp(dcSdp.replace("m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "m=video 9 UDP/TLS/RTP/SAVPF 96"))).toBe(false);
    expect(validateRpc("remote.p2p", { sdp: dcSdp + "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" })).toBeNull();
  });

  test("remote.fs enforces safe workspace names, paths, and bounds", () => {
    expect(validateRpc("remote.fs", { op: "tree", ws: "proj" })).toEqual({ op: "tree", ws: "proj", path: "" });
    expect(validateRpc("remote.fs", { op: "find", ws: "w1", q: "app", dirs: true })).toEqual({ op: "find", ws: "w1", q: "app", dirs: true });
    expect(validateRpc("remote.fs", { op: "read", ws: "proj", path: "src/index.ts", from: 10, lines: 50 })).toEqual({ op: "read", ws: "proj", path: "src/index.ts", from: 10, lines: 50 });
    expect(validateRpc("remote.fs", { op: "chunk", ws: "proj", path: "dist/out.bin", offset: 0 })).toEqual({ op: "chunk", ws: "proj", path: "dist/out.bin", offset: 0 });
    expect(validateRpc("remote.fs", { op: "read", ws: "proj", path: "../etc/passwd" })).toBeNull();
    expect(validateRpc("remote.fs", { op: "tree", ws: "proj", path: ".git" })).toBeNull();
    expect(validateRpc("remote.fs", { op: "chunk", ws: "proj", path: "a.bin", offset: -5 })).toBeNull();
    expect(validateRpc("remote.fs", { op: "write", ws: "proj", path: "a.txt" })).toBeNull();
  });
});

describe("e2e PQ RPC validation", () => {
  test("rtc.open: the optional wire version is a small whole number, absent from older tabs", () => {
    const sdp = ["v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0",
      "a=ice-ufrag:abcd", "a=ice-pwd:abcdefghijklmnopqrstuvwx",
      "a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF", "a=setup:actpass", ""].join("\r\n");
    const base = { sdp, offer: initiateKeyExchange().offer, client: "client-abcdefgh", ice: [] };
    expect(validateRpc("rtc.open", base)).not.toHaveProperty("wire");
    expect(validateRpc("rtc.open", { ...base, wire: 2 })).toMatchObject({ wire: 2 });
    for (const wire of [0, -1, 2.5, "2", 1e9, null]) expect(validateRpc("rtc.open", { ...base, wire })).toBeNull();
  });

  test("accepts valid e2e.open offers and e2e.rpc envelopes, rejects malformed inputs", () => {
    const kx = initiateKeyExchange();
    expect(validateRpc("e2e.open", kx.offer)).toEqual(kx.offer);
    expect(validateRpc("e2e.open", { mlkemPk: "short", x25519Pk: "x", nonce: "y" })).toBeNull();
    const env = { sid: "0123456789abcdef", seq: 1, iv: "AAAAAAAAAAAAAAAA", ct: "A".repeat(24) };
    expect(validateRpc("e2e.rpc", env)).toEqual(env);
    expect(validateRpc("e2e.rpc", { ...env, seq: 0 })).toBeNull();
    expect(validateRpc("e2e.rpc", { ...env, sid: "bad" })).toBeNull();
  });
});

test("mesh edits accept only shared device preferences", () => {
  for (const [field, value] of [["name", ""], ["favorite", "on"], ["group", "Work"]]) {
    const edit = { id: "abc", field, value };
    expect(validateRpc("mesh.set", edit)).toEqual(edit);
  }
  for (const [field, value] of [["policy", "on"], ["favorite", "yes"], ["group", "x".repeat(65)], ["name", "a\nb"]]) {
    expect(validateRpc("mesh.set", { id: "abc", field, value })).toBeNull();
  }
});
