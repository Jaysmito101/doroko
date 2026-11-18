import { expect, test } from "bun:test";
import { RETRY_WAITS_MS, transientFailure } from "./continuous.ts";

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

test("retries are spaced out and limited", () => {
  expect(RETRY_WAITS_MS.length).toBe(3);
  expect([...RETRY_WAITS_MS].sort((a, b) => a - b)).toEqual(RETRY_WAITS_MS);
});
