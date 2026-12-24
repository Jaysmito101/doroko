import { expect, test } from "bun:test";
import type { Turn } from "../shared/agentchat.ts";
import { validateRpc } from "../shared/rpc.ts";
import { claudeParser } from "./agentparse.ts";
import { CHECK_INTERVAL, limitWait, nextCheck, resetTime } from "./chatlimits.ts";

const endedAt = Date.parse("2026-12-24T00:30:58Z");
const text = "You've hit your 5-hour limit · resets 7:50am (Asia/Kolkata)";
const turn: Turn = { id: "abcdef123456", state: "error", startedAt: endedAt - 1000, endedAt, rev: 1, prompt: "continue", attachments: [], blocks: [{ k: "error", text }] };

test("the reported clock uses the agent's zone and failure date, including midnight rollover", () => {
  expect(limitWait(turn)).toEqual({ turn: turn.id, kind: "reset", at: Date.parse("2026-12-24T02:20:05Z") });
  expect(resetTime("resets 1am (Asia/Kolkata)", endedAt)).toBe(Date.parse("2026-12-24T19:30:00Z"));
  expect(resetTime("resets Dec 26 at 11:45pm (America/New_York)", endedAt)).toBe(Date.parse("2026-12-27T04:45:00Z"));
  expect(resetTime("resets 11:45pm (Invalid/Place)", endedAt)).toBeUndefined();
  expect(resetTime("try again in 10 minutes", endedAt)).toBe(endedAt + 600_000);
});

test("a rejected window's timestamp takes priority, warnings alone do not schedule anything", () => {
  for (const status of ["rejected", "allowed_warning"]) {
    const parse = claudeParser();
    expect(parse(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status, resetsAt: endedAt / 1000 + 120 } }))).toEqual([]);
    const err = parse(JSON.stringify({ type: "result", is_error: true, result: text })).find((e) => e.t === "error");
    expect(err?.limitResetAt).toBe(status === "rejected" ? endedAt + 120_000 : undefined);
  }
  expect(limitWait({ ...turn, limitResetAt: endedAt + 120_000 })?.at).toBe(endedAt + 125_000);
});

test("only a failed chat ending with a usage limit can resume", () => {
  for (const state of ["done", "stopped", "running"] as const) expect(limitWait({ ...turn, state })).toBeUndefined();
  for (const extra of [{ imported: true }, { job: "scheduled" }, { via: "compact" }] as const) expect(limitWait({ ...turn, ...extra })).toBeUndefined();
  for (const reason of ["exit 429", "spending limit reached", "turn limit", "invalid API key", "network failed"]) {
    expect(limitWait({ ...turn, blocks: [{ k: "text", text }, { k: "error", text: reason }] })).toBeUndefined();
  }
  expect(limitWait({ ...turn, blocks: [...turn.blocks, { k: "text", text: "completed" }] })).toBeUndefined();
});

test("check usage if a limit has no clock, wait out exhausted windows and avoid hot loops", () => {
  expect(limitWait({ ...turn, blocks: [{ k: "error", text: "You've hit your usage limit. Upgrade or try again later." }] })?.kind).toBe("check");
  const available = { label: "session", usedPercent: 4 };
  const full = { label: "week", usedPercent: 100, resetsAt: endedAt + 900_000 };
  expect(nextCheck([available, full], turn, endedAt)?.at).toBe(full.resetsAt + 5000);
  expect(nextCheck([{ ...full, resetsAt: undefined, resetText: "7:50am (Asia/Kolkata)" }], turn, endedAt)?.at).toBe(Date.parse("2026-12-24T02:20:05Z"));
  expect(nextCheck([available], turn, endedAt)?.at).toBe(endedAt + CHECK_INTERVAL);
  expect(nextCheck([available], turn, endedAt + CHECK_INTERVAL)).toBeUndefined();
  expect(limitWait({ ...turn, via: "resume", limitResetAt: endedAt + 1 })?.at).toBe(endedAt + CHECK_INTERVAL);
});

test("the setting is an explicit boolean, only the dedicated RPC changes existing threads", () => {
  const thread = "0123456789abcdef", args = { agent: "codex", prompt: "go", ws: "w1" };
  expect(validateRpc("chat.send", { ...args, autoContinue: true })).toEqual({ ...args, autoContinue: true });
  expect(validateRpc("chat.send", { ...args, thread, autoContinue: true })).toBeNull();
  expect(validateRpc("chat.send", { ...args, autoContinue: "false" })).toBeNull();
  expect(validateRpc("chat.autoContinue", { thread, enabled: false })).toEqual({ thread, enabled: false });
  expect(validateRpc("chat.autoContinue", { thread, enabled: "true" })).toBeNull();
  expect(validateRpc("chat.autoContinue", { thread: "bad", enabled: true })).toBeNull();
});
