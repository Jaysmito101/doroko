import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A throwaway config folder and home, set before the modules read them (see chatthreads.test.ts).
const tmp = mkdtempSync(join(tmpdir(), "doroko-handover-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
const { configDir } = await import("./paths.ts");
const chat = await import("./agentchat.ts");
const { CAL_LIMITS } = await import("../shared/calendar.ts");
const { validateRpc } = await import("../shared/rpc.ts");
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});
const log = { info() {}, warn() {}, error() {} } as any;
const proj = join(tmp, "proj"); mkdirSync(proj); mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "w1", name: "app", path: proj }]));

const U = "1111111111111111", from = { agent: "Claude Code", device: "laptop", workspace: "app", title: "Fix login" };
const turn = (prompt: string, blocks: unknown[], over = {}) => ({ id: "t", prompt, attachments: [{ id: "x" }], startedAt: 1, endedAt: 2, state: "done", blocks, rev: 1, ...over });
const give = (id: string, bundle: unknown) => {
  const b64 = Buffer.from(JSON.stringify(bundle)).toString("base64"), total = Math.ceil(b64.length / CAL_LIMITS.chunk);
  for (let i = 0; i < total; i++) chat.importChunk(id, i, total, b64.slice(i * CAL_LIMITS.chunk, (i + 1) * CAL_LIMITS.chunk));
  return total;
};

test("a handed-over conversation arrives whole, cleaned, with its transcript in a private file; and can be handed on", () => {
  const long = "é".repeat(60_000);
  expect(give(U, { v: 1, turns: [
    turn("fix the login", [{ k: "text", text: long }, { k: "tool", id: "1", name: "Edit", input: "{}", status: "running", output: "x" }, { k: "evil", html: "<script>" }, { k: "ask", id: "a", question: "ok?", options: [], state: "waiting" }], { state: "running" }),
    { nonsense: true },
  ], transcript: "# Fix login\nfull history" })).toBeGreaterThan(1);
  const t = chat.importThread(log, { ws: "w1", upload: U, agent: "codex", from });
  expect(t).toMatchObject({ agent: "codex", title: "Fix login", turns: 1, running: false, from });
  const got = chat.poll(t.id, 0).turns[0]!;
  expect(got).toMatchObject({ prompt: "fix the login", state: "done", imported: true, attachments: [] });
  expect(got.blocks.map((b) => b.k)).toEqual(["text", "tool", "ask"]); // unknown blocks are dropped
  expect((got.blocks[0] as any).text).toBe(long);
  expect((got.blocks[2] as any).state).toBe("cancelled"); // a question nobody can answer any more
  expect(readFileSync(join(configDir(), "handovers", `${t.id}.md`), "utf8")).toContain("full history");

  expect(chat.transcript(t.id, 2000).text.length).toBeLessThanOrEqual(2000);
  const out = JSON.parse(Buffer.from(chat.exportThread(t.id).bundle, "base64").toString("utf8"));
  expect(out.turns).toHaveLength(1); expect(out.transcript).toContain("fix the login");

  chat.handedOver(log, t.id, { dev: "d2", device: "server", ws: "w2", thread: U, agent: "opencode" }, false);
  expect(chat.list().find((x) => x.id === t.id)!.handedOver).toMatchObject({ device: "server", thread: U });
  const side = chat.branch(log, t.id, got.id); // side threads still open from it, also on a reply that was brought over
  expect(side).toMatchObject({ ws: "w1", branch: { parent: t.id } }); expect(side.handedOver).toBeUndefined();
  chat.handedOver(log, t.id, { dev: "d2", device: "server", ws: "w2", thread: U, agent: "opencode" }, true);
  expect(chat.list().some((x) => x.id === t.id)).toBe(false);
  expect(existsSync(join(configDir(), "handovers", `${t.id}.md`))).toBe(false); // its history goes with it
});

test("incomplete, unreadable or misplaced histories are refused", () => {
  expect(() => chat.importThread(log, { ws: "w1", upload: "2222222222222222", agent: "codex", from })).toThrow(/fully arrived/);
  chat.importChunk("3333333333333333", 0, 2, "AAAA");
  expect(() => chat.importThread(log, { ws: "w1", upload: "3333333333333333", agent: "codex", from })).toThrow(/fully arrived/);
  expect(() => chat.importChunk("3333333333333333", 1, 3, "AAAA")).toThrow(/bad/);
  give("4444444444444444", { v: 2 });
  expect(() => chat.importThread(log, { ws: "w1", upload: "4444444444444444", agent: "codex", from })).toThrow(/unreadable/);
  give("5555555555555555", { v: 1, turns: [], transcript: "" });
  expect(() => chat.importThread(log, { ws: "nope", upload: "5555555555555555", agent: "codex", from })).toThrow(/unknown workspace/);
});

test("the queue and handover requests are validated", () => {
  const send = { ws: "w1", agent: "codex", prompt: "go" };
  expect(validateRpc("chat.send", { ...send, job: U, origin: "queue", context: "hello", contextTitle: "t" })).toMatchObject({ job: U, origin: "queue", context: "hello" });
  for (const bad of [{ job: "x" }, { origin: "evil" }, { context: "a\u0000b" }, { context: "x".repeat(CAL_LIMITS.context + 1) }]) expect(validateRpc("chat.send", { ...send, ...bad })).toBeNull();
  expect(validateRpc("chat.handedover", { thread: U, to: { dev: "../x", device: "s", ws: "w", thread: U, agent: "codex" } })).toBeNull();
  expect(validateRpc("chat.import", { ws: "w1", upload: U, agent: "bash", from })).toBeNull();
});
