import { expect, test } from "bun:test";
import { argsFor, RETRY_WAITS_MS, transientFailure } from "./continuous.ts";

test("provider and network hiccups count as temporary", () => {
  for (const out of [
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    "API Error: 500 Internal server error",
    "error: status 503 Service Unavailable",
    "502 Bad Gateway",
    "Request timed out.",
    "TypeError: fetch failed",
    "Error: read ECONNRESET",
    "getaddrinfo ENOTFOUND api.anthropic.com",
    "stream disconnected before completion",
    "Connection error.",
  ]) expect(transientFailure(out)).toBe(true);
});

test("ordinary failures do not, so a real problem still stops the run", () => {
  for (const out of [
    "the agent stopped because it reached its turn limit",
    "Error: Cannot find module './foo'",
    "fatal: not a git repository",
    "Changed 500 lines in 3 files",          // a number on its own is not an HTTP status
    "Invalid API key · Please run /login",
    "",
  ]) expect(transientFailure(out)).toBe(false);
});

test("each CLI is asked to continue its own earlier session", () => {
  const base = { images: [], model: "m1", effort: "high" };
  const claude = argsFor("claude-code", { ...base, resume: "0f8e2a6c-1111-4222-8333-444455556666" });
  expect(claude.slice(0, 3)).toEqual(["-p", "--resume", "0f8e2a6c-1111-4222-8333-444455556666"]);
  const codex = argsFor("codex", { ...base, resume: "0f8e2a6c-1111-4222-8333-444455556666" });
  expect(codex.slice(0, 2)).toEqual(["exec", "resume"]);
  expect(codex.slice(-2)).toEqual(["0f8e2a6c-1111-4222-8333-444455556666", "-"]); // the prompt still comes on stdin
  expect(codex).toContain("--dangerously-bypass-approvals-and-sandbox");
  expect(codex).not.toContain("--color"); // `exec resume` does not take it
  expect(argsFor("opencode", { ...base, resume: "ses_abc" }).slice(0, 3)).toEqual(["run", "--session", "ses_abc"]);
  const agy = argsFor("antigravity", { ...base, resume: "conv-1" });
  expect(agy[agy.indexOf("--conversation") + 1]).toBe("conv-1");
  // A new Codex session is saved (no --ephemeral), so it can be continued later, as when run by hand.
  expect(argsFor("codex", base)).not.toContain("--ephemeral");
  // Never an option-like id.
  expect(argsFor("claude-code", { ...base, resume: "--help" })).not.toContain("--resume");
  expect(argsFor("codex", { ...base, resume: "-x" })[1]).not.toBe("resume");
});

test("retries are spaced out and limited", () => {
  expect(RETRY_WAITS_MS.length).toBe(3);
  expect([...RETRY_WAITS_MS].sort((a, b) => a - b)).toEqual(RETRY_WAITS_MS);
});
