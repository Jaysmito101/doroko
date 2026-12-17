import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A throwaway config folder and home (so the workspace below is inside the allowed roots), set before the modules read them.
const tmp = mkdtempSync(join(tmpdir(), "doroko-bridge-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
const { configDir } = await import("./paths.ts");
const bridge = await import("./bridge.ts");
const tools = await import("./tools.ts");
const schedule = await import("./schedule.ts");
const uplink = await import("./uplink.ts");
const { validateToolInput, validateScheduleInput, parseNotice, toolUrl } = await import("../shared/bridge.ts");
afterAll(() => {
  bridge._reset(); schedule.stop();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});

const proj = join(tmp, "proj");
mkdirSync(proj, { recursive: true }); mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "w1", name: "proj", path: proj }]));
const log = { info() {}, warn() {}, error() {} } as any;
const notices: any[] = [];
uplink.setSender((n) => notices.push(n));

type Ev = { asks: any[]; settled: any[]; notices: any[]; progress: any[]; scheduled: any[] };
function session(mode: "chat" | "run" = "chat") {
  const ev: Ev = { asks: [], settled: [], notices: [], progress: [], scheduled: [] };
  const s = bridge.open({ logger: log, mode, ws: "w1", cwd: proj, agent: "claude-code", ...(mode === "chat" ? { thread: "0123456789abcdef" } : {}), hooks: mode === "chat" ? {
    ask: (a) => ev.asks.push(a), settle: (...a) => ev.settled.push(a), notice: (n) => ev.notices.push(n), progress: (p) => ev.progress.push(p), scheduled: (x) => ev.scheduled.push(x),
  } : {} });
  const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => fetch(s.url + path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { authorization: `Bearer ${s.token}`, ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...init.headers },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  return { s, ev, call };
}

describe("bridge access control", () => {
  test("needs the session token, refuses browsers and foreign hosts, listens on loopback only", async () => {
    const { s, call } = session();
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect((await fetch(s.url + "/context")).status).toBe(401);
    expect((await fetch(s.url + "/context", { headers: { authorization: "Bearer " + "x".repeat(43) } })).status).toBe(401);
    expect((await call("/context", { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await call("/context", { headers: { host: "evil.example" } })).status).toBe(421);
    expect((await call("/context")).status).toBe(200);
    expect((await call("/ask/0123456789abcdef?wait=abc")).status).toBe(400); // a bad query is a clean 400, not a crash
    s.close();
    expect((await call("/context")).status).toBe(401); // the token dies with its reply
  });
  test("the guide and context describe the API without ever containing the token", async () => {
    const { s, call } = session();
    const g = await (await call("/skill")).text();
    expect(g).toContain("POST /ask"); expect(g).toContain("DOROKO_BRIDGE_TOKEN"); expect(g).not.toContain(s.token);
    expect(s.preamble()).not.toContain(s.token);
    const c = await (await call("/context")).json();
    expect(c.workspace.name).toBe("proj"); expect(c.canAsk).toBe(true); expect(c.conversation).toBe("0123456789abcdef");
    expect(s.env.DOROKO_BRIDGE_TOKEN).toBe(s.token);
    s.close();
  });
  test("the MCP config file for claude is private and removed when the session closes", () => {
    const { s } = session();
    const f = s.claudeMcpConfig();
    const cfg = JSON.parse(readFileSync(f, "utf8"));
    expect(cfg.mcpServers.doroko.url).toBe(s.url + "/mcp");
    if (process.platform !== "win32") expect(statSync(f).mode & 0o077).toBe(0);
    s.close();
    expect(existsSync(f)).toBe(false);
  });
});

describe("linked skills", () => {
  test("the root skill is a short index linking one skill per topic", async () => {
    const { s, call } = session();
    const root = await (await call("/skill")).text();
    for (const t of ["ask", "notify", "progress", "schedules", "tools", "skills", "context"]) expect(root).toContain(`(/skill/${t})`);
    expect(root).not.toContain("## Use it for"); // details live in the topic skills
    expect(s.preamble()).toContain("GET /skill/<topic>");
    const ask = await (await call("/skill/ask")).text();
    expect(ask).toContain("## Rules (enforced)"); expect(ask).toContain("At most 6 questions per reply"); expect(ask).toContain("doroko_ask");
    expect(ask).toContain("(/skill/notify)"); // related topics are linked
    const nope = await call("/skill/nope");
    expect(nope.status).toBe(404); expect((await nope.json()).skill).toBe("/skill");
    const cat = await (await call("/skill.json")).json();
    expect(cat.topics.find((t: any) => t.id === "ask")).toMatchObject({ available: true, skill: "/skill/ask" });
    s.close();
  });
  test("API answers link their skill, and errors name it", async () => {
    const { s, call } = session();
    const okR = await call("/notify", { body: { title: "x" } });
    expect(okR.headers.get("link")).toBe('</skill/notify>; rel="describedby"');
    const bad = await call("/notify", { body: {} });
    expect(bad.status).toBe(400); expect(await bad.json()).toMatchObject({ skill: "/skill/notify" });
    s.close();
  });
  test("outside chat the ask skill says it is unavailable", async () => {
    const { s, call } = session("run");
    expect(await (await call("/skill/ask")).text()).toContain("Not available in run mode");
    expect((await (await call("/skill.json")).json()).topics.find((t: any) => t.id === "ask").available).toBe(false);
    expect(s.preamble()).not.toContain("POST /ask");
    s.close();
  });
});

describe("questions, notices, progress", () => {
  test("ask waits for the answer from the dashboard", async () => {
    const { s, ev, call } = session();
    const pending = call("/ask?wait=20", { body: { question: "Deploy now?", options: ["Deploy", "Wait"] } }).then((r) => r.json());
    await Bun.sleep(150);
    expect(ev.asks.length).toBe(1);
    expect(bridge.waiting("0123456789abcdef")).toBe(true);
    expect(notices.at(-1)).toMatchObject({ kind: "ask", ws: "w1", thread: "0123456789abcdef" });
    expect(() => bridge.answer("0123456789abcdef", ev.asks[0].id, "Something else")).toThrow(/offered/); // options only, no free text
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Deploy");
    const r = await pending;
    expect(r).toMatchObject({ status: "answered", answer: "Deploy" });
    expect(ev.settled[0]).toEqual([ev.asks[0].id, "answered", "Deploy"]);
    expect(() => bridge.answer("0123456789abcdef", ev.asks[0].id, "Deploy")).toThrow();
    s.close();
  });
  test("an unanswered question says so, can be waited on again, and is cancelled when the reply ends", async () => {
    const { s, ev, call } = session();
    const r = await (await call("/ask?wait=0", { body: { question: "Name?" } })).json();
    expect(r.status).toBe("waiting"); expect(ev.asks[0].allowText).toBe(true);
    expect((await (await call(`/ask/${r.id}?wait=0`)).json()).status).toBe("waiting");
    s.close();
    expect(ev.settled.at(-1)).toEqual([r.id, "cancelled", undefined]);
  });
  test("runs without a live user cannot ask, and limits apply", async () => {
    const { s, call } = session("run");
    expect((await call("/ask", { body: { question: "?" } })).status).toBe(409);
    expect((await call("/notify", { body: { title: "Done" } })).status).toBe(200);
    expect((await call("/notify", { body: {} })).status).toBe(400);
    expect((await call("/notify", { body: { title: "x".repeat(500) } })).status).toBe(400);
    s.close();
  });
  test("notify and progress reach the conversation", async () => {
    const { s, ev, call } = session();
    await call("/notify", { body: { title: "Tests pass", body: "120 ok", level: "success" } });
    expect(ev.notices[0]).toEqual({ level: "success", title: "Tests pass", body: "120 ok" });
    expect(notices.at(-1)).toMatchObject({ kind: "notify", title: "Tests pass" });
    await call("/progress", { body: { label: "Testing", value: 3, max: 10 } });
    await call("/progress", { body: { done: true } });
    expect(ev.progress).toEqual([{ label: "Testing", value: 3, max: 10, done: false }, { label: "", done: true }]);
    s.close();
  });
});

describe("tools and skills", () => {
  test("script tools run with their inputs; http header values never leave the device", async () => {
    const script = tools.save({ kind: "script", name: "greet", description: "Say hi", command: [process.execPath, "-e", "const i=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log('hi '+i.who+' {{who}}')"], params: [{ name: "who", type: "string", description: "", required: true }] });
    tools.save({ kind: "skill", name: "release", description: "How to release", content: "# Release\nBump the version." });
    const http = tools.save({ kind: "http", name: "hook", url: "https://example.invalid/x", headers: [{ name: "Authorization", value: "Bearer sekret" }] });
    expect(JSON.stringify(tools.listViews())).not.toContain("sekret");
    expect(http.headerNames).toEqual(["Authorization"]);
    tools.save({ id: http.id, kind: "http", name: "hook", url: "https://example.invalid/y", headers: [{ name: "Authorization" }] }); // keep the saved value
    expect(tools.list().find((t) => t.id === http.id)!.headers).toEqual({ Authorization: "Bearer sekret" });
    expect(() => tools.save({ kind: "http", name: "hook2", url: "https://e.invalid", headers: [{ name: "X-Key" }] })).toThrow(/needs a value/);

    const { s, call } = session();
    const list = await (await call("/tools")).json();
    expect(list.map((t: any) => t.name).sort()).toEqual(["greet", "hook"]);
    const r = await (await call("/tools/greet", { body: { who: "Ada" } })).json();
    expect(r.ok).toBe(true); expect(r.output.trim()).toBe("hi Ada Ada");
    expect((await call("/tools/greet", { body: {} })).status).toBe(400); // required input missing
    expect((await call("/tools/nope", { body: {} })).status).toBe(404);
    expect(await (await call("/skills/release")).text()).toContain("Bump the version");
    const toolDoc = await (await call("/skill/tools/greet")).text();
    expect(toolDoc).toContain("# Tool: greet"); expect(toolDoc).toContain("`who` (string, required)");
    expect((await call("/tools/greet", { body: { who: "x" } })).headers.get("link")).toBe('</skill/tools/greet>; rel="describedby"');
    expect(s.preamble()).toContain("greet"); expect(s.preamble()).toContain("release");
    s.close();
    tools.remove(script.id);
  });
  test("tools scoped to another workspace are not offered", async () => {
    const t = tools.save({ kind: "skill", name: "elsewhere", content: "x", ws: "other" });
    const { s, call } = session();
    expect((await (await call("/skills")).json()).map((x: any) => x.name)).not.toContain("elsewhere");
    s.close(); tools.remove(t.id);
  });
});

describe("MCP", () => {
  test("initialize, list and call tools over streamable HTTP", async () => {
    const { s, ev, call } = session();
    const rpc = async (method: string, params: unknown = {}, id: number | null = 1) => (await call("/mcp", { body: { jsonrpc: "2.0", method, params, ...(id !== null ? { id } : {}) } }));
    const init = await (await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json();
    expect(init.result.protocolVersion).toBe("2025-03-26"); expect(init.result.serverInfo.name).toBe("doroko");
    expect((await rpc("notifications/initialized", {}, null)).status).toBe(202);
    const names = (await (await rpc("tools/list")).json()).result.tools.map((t: any) => t.name);
    expect(names).toContain("doroko_ask"); expect(names).toContain("doroko_schedule"); expect(names).toContain("hook");
    const askTool = (await (await rpc("tools/list")).json()).result.tools.find((t: any) => t.name === "doroko_ask");
    expect(askTool.description).toContain("Rules:"); expect(askTool.description).toContain(`topic "ask"`);
    const g = await (await rpc("tools/call", { name: "doroko_guide", arguments: { topic: "schedules" } })).json();
    expect(g.result.content[0].text).toContain("# Schedule a follow-up run");
    const called = await (await rpc("tools/call", { name: "doroko_notify", arguments: { title: "From MCP" } })).json();
    expect(called.result.isError).toBe(false); expect(ev.notices.at(-1).title).toBe("From MCP");
    const bad = await (await rpc("tools/call", { name: "doroko_notify", arguments: {} })).json();
    expect(bad.result.isError).toBe(true);
    expect((await (await rpc("nope")).json()).error.code).toBe(-32601);
    s.close();
  });
});

describe("schedules", () => {
  test("an agent schedules, lists and cancels its own follow-ups; the scheduler runs them", async () => {
    const { s, ev, call } = session();
    const r = await (await call("/schedules", { body: { prompt: "Check the deploy", inMinutes: 30, every: 60 } })).json();
    expect(r.conversation).toBe("0123456789abcdef");
    expect(ev.scheduled[0].every).toBe(60);
    expect((await (await call("/schedules")).json()).map((x: any) => x.id)).toContain(r.id);
    expect((await call("/schedules", { body: { prompt: "x", every: 1, inMinutes: 1 } })).status).toBe(400);
    expect((await call(`/schedules/${r.id}`, { method: "DELETE" })).status).toBe(200);
    expect(schedule.list().length).toBe(0);
    s.close();
  });
  test("dashboard schedules are validated", () => {
    expect(validateScheduleInput({ ws: "w1", agent: "codex", prompt: "hi", at: Date.now() })).not.toBeNull();
    expect(validateScheduleInput({ ws: "w1", agent: "bash", prompt: "hi", at: Date.now() })).toBeNull();
    expect(validateScheduleInput({ ws: "w1", agent: "codex", prompt: "hi", at: Date.now(), every: 2 })).toBeNull();
    expect(validateScheduleInput({ ws: "../x", agent: "codex", prompt: "hi", at: Date.now() })).toBeNull();
  });
});

describe("shared validation", () => {
  test("tool definitions", () => {
    expect(validateToolInput({ kind: "script", name: "Bad Name", command: ["ls"] })).toBeNull();
    expect(validateToolInput({ kind: "script", name: "doroko_x", command: ["ls"] })).toBeNull(); // reserved for built-ins
    expect(validateToolInput({ kind: "script", name: "ok", command: [] })).toBeNull();
    expect(validateToolInput({ kind: "script", name: "ok", command: ["ls\n"] })).toBeNull();
    expect(validateToolInput({ kind: "http", name: "ok", url: "http://example.com" })).toBeNull(); // plain http only on loopback
    expect(validateToolInput({ kind: "http", name: "ok", url: "http://127.0.0.1:9/x" })).not.toBeNull();
    expect(validateToolInput({ kind: "http", name: "ok", url: "https://u:p@example.com" })).toBeNull();
    expect(validateToolInput({ kind: "http", name: "ok", url: "https://e.com", headers: [{ name: "Cookie", value: "x" }] })).toBeNull();
    expect(validateToolInput({ kind: "http", name: "ok", url: "https://e.com", headers: [{ name: "X", value: "a\r\nb" }] })).toBeNull();
    expect(toolUrl("https://api.example.com/{{id}}/run")).not.toBeNull();
    expect(validateToolInput({ kind: "skill", name: "ok", content: "" })).toBeNull();
  });
  test("notices from a device are cleaned", () => {
    expect(parseNotice({ ws: "w1", kind: "notify", level: "weird", title: "  a\u0007b ", body: "x" })).toEqual({ t: "notice", ws: "w1", kind: "notify", level: "info", title: "a b", body: "x" });
    expect(parseNotice({ ws: "w1", kind: "shell", title: "a", body: "" })).toBeNull();
    expect(parseNotice({ ws: "../w", kind: "notify", title: "a", body: "" })).toBeNull();
    expect(parseNotice({ ws: "w1", kind: "notify", title: "   ", body: "" })).toBeNull();
  });
});
