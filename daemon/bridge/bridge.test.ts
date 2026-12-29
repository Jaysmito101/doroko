import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A throwaway config folder and home (so the workspace below is inside the allowed roots), set before the modules read them.
const tmp = mkdtempSync(join(tmpdir(), "doroko-bridge-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
const { configDir } = await import("../paths.ts");
const bridge = await import("./index.ts");
const tools = await import("./toolstore.ts");
const uplink = await import("../uplink.ts");
const schedule = await import("../schedule.ts");
const { CAPABILITIES } = await import("./capabilities/index.ts");
const { parseInput, schema } = await import("./input.ts");
const { AUTO_DIRECT_MAX, LIST_MAX } = await import("./registry.ts");
const { validateToolInput, parseNotice, toolUrl } = await import("../../shared/bridge.ts");
afterAll(() => {
  bridge._reset(); uplink.connect(null);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});

const proj = join(tmp, "proj");
mkdirSync(proj, { recursive: true }); mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "w1", name: "proj", path: proj }]));
const log = { info() {}, warn() {}, error() {} } as any;
const notices: any[] = [];
/** A stand-in for the server: collects notices, answers calendar requests. */
const asked: { method: string; params: any }[] = [];
let serverAnswer: (method: string, params: any) => { ok: boolean; result?: unknown; error?: string } = () => ({ ok: true, result: [] });
const connect = () => uplink.connect({ send: (m: any) => {
  if (m.t === "notice") notices.push(m);
  if (m.t === "req") { asked.push({ method: m.method, params: m.params }); queueMicrotask(() => uplink.onResponse({ id: m.id, ...serverAnswer(m.method, m.params) })); }
} });
connect();

type Ev = { asks: any[]; settled: any[]; notices: any[]; progress: any[]; scheduled: any[]; media: any[]; widgets: any[] };
function session(mode: "chat" | "run" = "chat", threadId = "0123456789abcdef") {
  const ev: Ev = { asks: [], settled: [], notices: [], progress: [], scheduled: [], media: [], widgets: [] };
  const s = bridge.open({ logger: log, mode, ws: "w1", cwd: proj, agent: "claude-code", ...(mode === "chat" ? { thread: threadId } : {}), hooks: mode === "chat" ? {
    widget: w => ev.widgets.push(w),
    ask: (a: any) => ev.asks.push(a), settle: (...a: any[]) => ev.settled.push(a), notice: (n: any) => ev.notices.push(n), progress: (p: any) => ev.progress.push(p), scheduled: (x: any) => ev.scheduled.push(x), media: (m: any) => ev.media.push(m),
  } : {} });
  const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => fetch(s.url + path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { authorization: `Bearer ${s.token}`, ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...init.headers },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const mcp = async (method: string, params: unknown = {}, id: number | null = 1) => call("/mcp", { body: { jsonrpc: "2.0", method, params, ...(id !== null ? { id } : {}) } });
  const mcpCall = async (name: string, args: unknown = {}) => (await (await mcp("tools/call", { name, arguments: args })).json()).result as { content: { text: string }[]; isError: boolean };
  const mcpTools = async () => ((await (await mcp("tools/list")).json()).result.tools as any[]);
  return { s, ev, call, mcpCall, mcpTools, mcp };
}

describe("capability modules (the contract every module under capabilities/ must meet)", () => {
  test("ids, routes, addresses and MCP names are unique; every action and input is documented", () => {
    const ids = new Set<string>(), routes = new Set<string>(), mcp = new Set<string>();
    for (const c of CAPABILITIES) {
      expect(c.id).toMatch(/^[a-z]{1,20}$/); expect(ids.has(c.id)).toBe(false); ids.add(c.id);
      expect(c.base).toBe("/" + c.id);
      expect(c.title && c.summary).toBeTruthy();
      for (const a of c.actions) {
        expect(a.name).toMatch(/^[a-z]{1,20}$/);
        expect(a.summary).toBeTruthy();
        const r = `${a.method} ${c.base}${a.path}`;
        expect(routes.has(r)).toBe(false); routes.add(r);
        for (const p of a.path.match(/\{(\w+)\}/g) ?? []) expect(a.input?.some((f) => f.name === p.slice(1, -1) && f.in === "path")).toBe(true);
        for (const f of a.input ?? []) expect(f.desc).toBeTruthy();
        if (a.mcp) { expect(a.mcp).toMatch(/^doroko_[a-z_]+$/); expect(mcp.has(a.mcp)).toBe(false); mcp.add(a.mcp); }
      }
      for (const r of c.related) expect(CAPABILITIES.some((x) => x.id === r)).toBe(true);
      if (c.example) expect(c.actions.some((a) => `${c.id}.${a.name}` === c.example!.action)).toBe(true);
    }
    expect(mcp.size).toBeLessThanOrEqual(8); // pinned tools stay few: everything else goes through doroko_call
  });
  test("one input declaration validates, documents and gives the MCP schema", () => {
    const fields = [{ name: "allowText", type: "boolean", desc: "x" }, { name: "options", type: "string[]", maxItems: 2, max: 3, desc: "x" }, { name: "level", type: "enum", values: ["a", "b"], desc: "x" }, { name: "n", type: "integer", min: 1, maxValue: 5, required: true, desc: "x" }] as any;
    expect(parseInput(fields, { allow_text: "true", options: ["a", "a", "b"], level: "a", n: "3" })).toEqual({ allowText: true, options: ["a", "b"], level: "a", n: 3 });
    expect(() => parseInput(fields, {})).toThrow(/"n" is required/);
    expect(() => parseInput(fields, { n: 9 })).toThrow(/from 1 to 5/);
    expect(() => parseInput(fields, { n: 1, level: "c" })).toThrow(/one of: a, b/);
    expect(() => parseInput(fields, { n: 1, options: ["toolong"] })).toThrow();
    expect(schema(fields)).toMatchObject({ required: ["n"], properties: { options: { type: "array", maxItems: 2 }, level: { enum: ["a", "b"] } } });
  });
});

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
  test("docs and context never contain the token", async () => {
    const { s, call } = session();
    const g = await (await call("/skill")).text();
    expect(g).toContain("DOROKO_BRIDGE_TOKEN"); expect(g).not.toContain(s.token);
    expect(s.preamble()).not.toContain(s.token);
    const c = await (await call("/context")).json();
    expect(c.workspace.name).toBe("proj"); expect(c.canAsk).toBe(true); expect(c.conversation).toBe("0123456789abcdef");
    expect(s.env.DOROKO_BRIDGE_TOKEN).toBe(s.token);
    s.close();
  });
  test("the MCP config file for claude is private and removed when the session closes", () => {
    const { s } = session();
    const f = s.claudeMcpConfig();
    expect(JSON.parse(readFileSync(f, "utf8")).mcpServers.doroko.url).toBe(s.url + "/mcp");
    if (process.platform !== "win32") expect(statSync(f).mode & 0o077).toBe(0);
    s.close();
    expect(existsSync(f)).toBe(false);
  });
});

describe("the skill tree", () => {
  test("the index is short and links one skill per capability; each capability skill has its actions and enforced rules", async () => {
    const { s, call } = session();
    const root = await (await call("/skill")).text();
    for (const c of CAPABILITIES) expect(root).toContain(`(/skill/${c.id})`);
    expect(root).not.toContain("## Use it for"); // details live one level down
    expect(s.preamble()).toContain("GET /skill for the index"); expect(s.preamble().length).toBeLessThan(700);
    const ask = await (await call("/skill/ask")).text();
    expect(ask).toContain("## Rules (enforced)"); expect(ask).toContain("At most 6 questions per reply");
    expect(ask).toContain("address `ask.create`"); expect(ask).toContain("MCP `doroko_ask`");
    expect(ask).toContain("`question` (string, required; max 2000 chars)"); // input docs come from the same declaration as validation
    expect(ask).toContain("(/skill/notify)");
    const nope = await call("/skill/nope");
    expect(nope.status).toBe(404); expect((await nope.json()).skill).toBe("/skill");
    const cat = await (await call("/skill.json")).json();
    expect(cat.capabilities.find((c: any) => c.id === "triggers").actions.map((a: any) => a.address)).toEqual(["triggers.schedule", "triggers.wait", "triggers.check", "triggers.list", "triggers.queue", "triggers.cancel"]);
    s.close();
  });
  test("answers link their skill, and errors name it", async () => {
    const { s, call } = session();
    expect((await call("/notify", { body: { title: "x" } })).headers.get("link")).toBe('</skill/notify>; rel="describedby"');
    const bad = await call("/notify", { body: {} });
    expect(bad.status).toBe(400); expect(await bad.json()).toMatchObject({ skill: "/skill/notify" });
    expect(await (await call("/triggers/zz/cancel", { body: {} })).json()).toMatchObject({ skill: "/skill/triggers" });
    s.close();
  });
  test("outside chat, ask is marked unavailable everywhere", async () => {
    const { s, call, mcpTools } = session("run");
    expect(await (await call("/skill/ask")).text()).toContain("Not available in run mode");
    expect((await (await call("/skill.json")).json()).capabilities.find((c: any) => c.id === "ask").available).toBe(false);
    expect(s.preamble()).not.toMatch(/\bask\b/);
    expect(s.hints("ask me which one to use")).not.toMatch(/\bask:/);
    expect((await mcpTools()).map((t) => t.name)).not.toContain("doroko_ask");
    expect((await call("/ask", { body: { question: "?" } })).status).toBe(409);
    s.close();
  });
});

describe("code walkthroughs", () => {
  test("explanation prompts select a guide, including typing errors, without taking over routine edits or math", () => {
    const { s } = session();
    for (const [kind, prompts] of Object.entries({
      patch: ["explain the patch", "exlpain these code patches", "walk me through this diff", "what did you change?"],
      struct: ["whtat each filed ina struct does", "what does each filed do?", "explain the members of this class"],
      function: ["what a unciton does", "what does `scale(x)` do?", "what does sample(uv) do?", "walk me through `scale(x)`", "explain this code", "what do these lines do?"],
      flow: ["highlevle overview of sutff", "flowcharts", "draw a call graph", "how does the pipeline work?"],
    })) for (const prompt of prompts) {
      const hint = s.hints(prompt);
      expect(hint).toContain("code." + kind);
      expect(hint).not.toContain("visual.show");
    }
    for (const prompt of ["rename the struct field", "apply the patch", "update the data flow", "fix the function", "explain this diff in text only", "no flowchart, explain the architecture", "no code walkthrough, explain the function", "I don't want a diagram, explain the code", "just code for this function"]) {
      expect(s.hints(prompt)).not.toMatch(/code\.|visual\.show/);
    }
    for (const prompt of ["how does gamma change the image?", "explain the field of view", "plot a quadratic function", "explain the diff between two matrices", "explain f(x) = x^2", "how does sqrt(x) work?"]) {
      expect(s.hints(prompt)).toContain("visual.show");
    }
    s.close();
  });
  const title = "Example", why = "Reason", note = {title, why};
  const diff = "diff --git a/a.ts b/a.ts\r\n@@ -10 +10 @@\r\n-  a(1)\r\n+  a(2)\r\n";
  test("HTTP and MCP publish annotated source as inert text in the existing widget sandbox", async () => {
    const { s, ev, call, mcpCall } = session();
    const guide = CAPABILITIES.find(c => c.id === "code")!;
    const docs = await (await call("/skill/code")).text();
    for (const a of guide.actions) expect(docs).toContain("code." + a.name);
    expect((await mcpCall("doroko", guide.example)).isError).toBeFalsy();
    expect((await call("/code/patch", {body:{title, diff, notes:[note]}})).status).toBe(200);
    expect((await call("/code/struct", {body:{title, fields:[{name:"x", type:"Vec<T>", why}]}})).status).toBe(200);
    const source = "  </script><script>bad()</script>\r\n  return x;";
    expect((await mcpCall("doroko", {action:"code.function", input:{title, source, startLine:41, steps:[{...note,line:1,end:2}]}})).isError).toBeFalsy();
    expect(ev.widgets).toHaveLength(4);
    const specs = ev.widgets.map(({html}) => {
      expect(html.match(/<\/script>/g)).toHaveLength(1);
      return JSON.parse(JSON.parse(html.match(/dorokoCode\(JSON.parse\((.*)\)\)/)[1]));
    });
    expect(specs[0].edges[0]).toMatchObject({from:1,to:3});
    expect(specs[1].items[0]).toMatchObject({file:"a.ts", adds:1, dels:1, why});
    expect(specs[1].items[0].lines[1]).toMatchObject({n:10,text:"  a(2)"});
    expect(specs[2].items[0].type).toBe("Vec<T>");
    expect(specs[3]).toMatchObject({startLine:41,lines:source.split("\r\n")});
    s.close();
  });
  test("invalid ranges, disconnected maps and incomplete patches do not consume a widget", async () => {
    const { s, ev, call } = session();
    const nodes = [note,note];
    for (const [name, input] of [
      ["struct",{fields:[]}], ["struct",{fields:[{name:"x",why}]}],
      ["patch",{diff,notes:[note,note]}], ["patch",{diff:diff.split("+  a")[0],notes:[note]}],
      ["function",{source:"a",steps:[{...note,line:2}]}], ["function",{source:"a\nb",steps:[{...note,line:2,end:1}]}],
      ["flow",{nodes,edges:[{from:1,to:3}]}], ["flow",{nodes,edges:[{from:2,to:1}]}],
    ] as const) expect((await call("/code/" + name, {body:{title,...input}})).status).toBe(400);
    expect(ev.widgets).toHaveLength(0);
    expect((await call("/code/flow", {body:{title,nodes,edges:[{from:1,to:2},{from:2,to:1}]}})).status).toBe(200);
    s.close();
    const run = session("run");
    expect(run.s.hints("explain this patch")).not.toContain("code.patch");
    expect((await run.call("/code/flow", {body:{title,nodes}})).status).toBe(409);
    run.s.close();
  });
});

describe("interactive explanations", () => {
  test("guidance follows learning intent and the topic, including misspellings", () => {
    const { s } = session();
    for (const prompt of ["visualziatiosn", "explaintations", "expaliantion", "ciausaliaitosn", "grpahs", "exlpain", "I am tryign to udnerstand this", "walk me through it", "draw a diagram"]) {
      expect(s.hints(prompt)).toContain("visual.show");
    }
    for (const prompt of ["why does this shdaer band?", "image processing", "what is convolutoin?", "explain WGSL sampling"]) {
      expect(s.hints(prompt)).toContain("pixels()");
    }
    for (const prompt of ["algorithm research", "what is binary search?", "trying to understand recusrion"]) expect(s.hints(prompt)).toContain("cells");
    for (const prompt of ["derive x^2", "what is a matrix?", "intuition for a derivative", "show me the math"]) expect(s.hints(prompt)).toContain("plot()");
    for (const prompt of ["chat", "fix the shader compile error", "compile Visual Studio", "remote update", "fix virtualization", "change graph.ts", "see `plot(x)`", "fix ```js\nexplain()\n```", "explain in plain text only", "no visuals, why does this work?", "explain shaders without a diagram", "just code for binary search"]) {
      expect(s.hints(prompt)).not.toContain("visual.show");
    }
    s.close();
  });
  test("HTTP and MCP show ordinary widgets, preserve JSON and share updates and limits", async () => {
    const { s, ev, call, mcpCall } = session();
    const { WIDGET_LIMITS, VISUAL_MARKER } = await import("../../shared/widget.ts");
    expect(await (await call("/skill/visual")).text()).toContain("pixels(fn");
    const example = CAPABILITIES.find(c => c.id === "visual")!.example!;
    expect((await mcpCall("doroko", example)).isError).toBeFalsy();
    expect(ev.widgets[0].html.startsWith(VISUAL_MARKER)).toBe(true);
    const title = "</script><script>test</script>";
    const r = await call("/visual", { body: { title, steps: [{ title, cells: [4, 1], active: [1] }], data: { x: 1 } } });
    expect(r.status).toBe(200);
    const { id } = await r.json();
    expect(ev.widgets[1]).toMatchObject({ id, title, data: '{"x":1}' });
    expect(ev.widgets[1].html.match(/<\/script>/g)).toHaveLength(1);
    expect((await call("/widget/" + id, { body: { data: { x: 3 } } })).status).toBe(200);
    expect(ev.widgets[2]).toEqual({ id, data: '{"x":3}' });
    for (let j = 2; j < WIDGET_LIMITS.perTurn; j++) expect((await call("/widget", { body: { title, html: "ok" } })).status).toBe(200);
    expect((await call("/visual", { body: example.input })).status).toBe(429);
    s.close();
  });
  test("bad scenes do not use a slot, and run mode has no visual hints or actions", async () => {
    const { s, ev, call } = session();
    const a = { title: "a", bars: { time: 1 } }, b = { title: "b", cells: [1, 2] };
    const slider = { key: "A", min: 0, max: 1, value: 0.5 };
    for (const input of [{}, { steps: [a,b] }, { steps: [a,{ title: "b", bars: { cost: 2 } }] },
      { steps: [{ ...b, active: [2] }] }, { steps: [b,b], timeline: false }, { steps: [b], controls: [slider] },
      { draw: "x", controls: [slider,slider] }, { draw: "x", controls: [{ ...slider, value: 2 }] },
      { draw: "x", data: { x: "a".repeat(30001) } }, { draw: "<".repeat(15000) }]) {
      expect((await call("/visual", { body: { title: "Example", ...input } })).status).toBe(400);
    }
    expect(ev.widgets).toHaveLength(0);
    s.close();
    const run = session("run");
    expect(run.s.hints("explain this algorithm")).not.toContain("visual.show");
    expect((await run.call("/visual", { body: { title: "A", steps: [a] } })).status).toBe(409);
    run.s.close();
  });
});

describe("questions, notices, progress", () => {
  test("ask waits for the answer from the dashboard", async () => {
    const { s, ev, call } = session();
    const pending = call("/ask?wait=20", { body: { question: "Deploy now?", options: ["Deploy", "Wait"] } }).then((r) => r.json());
    await Bun.sleep(150);
    expect(ev.asks.length).toBe(1);
    expect(bridge.waiting("0123456789abcdef")).toBe(true);
    expect(notices).toEqual([]); // sealed into this device's own inbox: nothing about it reaches the server
    expect(() => bridge.answer("0123456789abcdef", ev.asks[0].id, "Something else")).toThrow(/offered/);
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Deploy");
    expect(await pending).toMatchObject({ status: "answered", answer: "Deploy" });
    expect(ev.settled[0]).toEqual([ev.asks[0].id, "answered", "Deploy"]);
    expect(() => bridge.answer("0123456789abcdef", ev.asks[0].id, "Deploy")).toThrow();
    s.close();
  });
  test("an unanswered question can be waited on again, and stays open when the reply ends; an approval is closed", async () => {
    const { s, ev, call } = session();
    const r = await (await call("/ask?wait=0", { body: { question: "Name?" } })).json();
    expect(r.status).toBe("waiting"); expect(ev.asks[0].allowText).toBe(true);
    expect((await (await call(`/ask/${r.id}?wait=0`)).json()).status).toBe("waiting");
    void (await import("./capabilities/ask.ts")).approve(s.session, "k", "Run it?"); const ok = ev.asks[1]; expect(ok.options).toEqual(["Allow", "Deny"]); expect(ok.later).toBeUndefined();
    s.close();
    expect(ev.settled.map((x) => x.slice(0, 2))).toEqual([[r.id, "open"], [ok.id, "cancelled"]]);
    expect(bridge.waiting("0123456789abcdef")).toBe(false);
  });
  test("notify and progress reach the conversation; limits apply", async () => {
    const { s, ev, call } = session();
    await call("/notify", { body: { title: "Tests pass", body: "120 ok", level: "success" } });
    expect(ev.notices[0]).toEqual({ level: "success", title: "Tests pass", body: "120 ok" });
    expect(notices).toEqual([]); // sealed into this device's own inbox: nothing about it reaches the server
    expect((await call("/notify", { body: { title: "x".repeat(500) } })).status).toBe(400);
    await call("/progress", { body: { label: "Testing", value: 3, max: 10 } });
    await call("/progress", { body: { done: true } });
    expect((await call("/progress", { body: {} })).status).toBe(400);
    expect(ev.progress).toEqual([{ label: "Testing", value: 3, max: 10, done: false }, { label: "", done: true }]);
    s.close();
  });
});

describe("the person's tools and skills", () => {
  test("script tools run with their inputs; http header values never leave the device", async () => {
    const script = tools.save({ kind: "script", name: "greet", description: "Say hi", command: [process.execPath, "-e", "const i=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log('hi '+i.who+' {{who}}')"], params: [{ name: "who", type: "string", description: "", required: true }] });
    const skill = tools.save({ kind: "skill", name: "release", description: "How to release", content: "# Release\nBump the version." });
    const http = tools.save({ kind: "http", name: "hook", url: "https://example.invalid/x", headers: [{ name: "Authorization", value: "Bearer sekret" }] });
    expect(JSON.stringify(tools.listViews())).not.toContain("sekret");
    expect(http.headerNames).toEqual(["Authorization"]);
    tools.save({ id: http.id, kind: "http", name: "hook", url: "https://example.invalid/y", headers: [{ name: "Authorization" }] }); // keep the saved value
    expect(tools.list().find((t) => t.id === http.id)!.headers).toEqual({ Authorization: "Bearer sekret" });
    expect(() => tools.save({ kind: "http", name: "hook2", url: "https://e.invalid", headers: [{ name: "X-Key" }] })).toThrow(/needs a value/);

    const { s, call, mcpCall, mcpTools } = session();
    expect((await (await call("/tools")).json()).map((t: any) => t.name).sort()).toEqual(["greet", "hook"]);
    const r = await (await call("/tools/greet", { body: { who: "Ada" } })).json();
    expect(r.ok).toBe(true); expect(r.output.trim()).toBe("hi Ada Ada");
    expect((await call("/tools/greet", { body: {} })).status).toBe(400);
    expect((await call("/tools/nope", { body: {} })).status).toBe(404);
    expect(await (await call("/skills/release")).text()).toContain("Bump the version");
    // hints: only for a message that points at a capability or a skill, nothing otherwise
    expect(s.hints("fix the failing test in parser.ts")).toBe("");
    // ordinary words that also mean something in code are not enough
    for (const m of ["Run this command and show me the output", "add an image upload to the table view", "revert the schedule change", "the release notes are wrong in the readme"]) expect(s.hints(m)).not.toContain("media:");
    expect(s.hints("Run this command and show me the output")).toBe("");
    expect(s.hints("send me a code review doc")).toContain("media.send");
    expect(s.hints("take a screenshot of the login page")).toContain("media:");
    expect(s.hints("please release the new version")).toContain("skills/release");
    const toolDoc = await (await call("/skill/tools/greet")).text();
    expect(toolDoc).toContain("# Tool: greet"); expect(toolDoc).toContain("`who` (string, required)");
    expect((await call("/tools/greet", { body: { who: "x" } })).headers.get("link")).toBe('</skill/tools/greet>; rel="describedby"');
    // few tools: named in the preamble, run through the one MCP tool
    expect((await mcpTools()).map((t) => t.name)).toEqual(["doroko"]);
    expect(s.preamble()).toContain("tools/greet");
    expect(JSON.parse((await mcpCall("doroko", { action: "tools/greet", input: { who: "Bo" } })).content[0]!.text).output.trim()).toBe("hi Bo Bo");
    s.close();
    for (const id of [script.id, skill.id, http.id]) tools.remove(id);
  });
  test("many tools: grouped pages, only pinned ones up front, everything reachable through the one tool", async () => {
    const made: string[] = [];
    for (let i = 0; i < LIST_MAX + 5; i++) made.push(tools.save({ kind: "script", name: `t${i}`, description: `tool ${i}`, group: i % 2 ? "ops" : "db", command: [process.execPath, "-e", "console.log('ran')"], ...(i === 3 ? { pinned: true } : {}) }).id);
    const { s, call, mcpCall, mcpTools } = session();
    expect((await mcpTools()).map((t) => t.name)).toEqual(["doroko"]);
    expect(s.preamble()).toContain(`tools (${LIST_MAX + 5} tools in 2 groups)`); expect(s.preamble()).not.toContain("t4");
    const page = await (await call("/skill/tools")).text();
    expect(page).toContain("open a group"); expect(page).toContain("(/skill/tools?group=ops)"); expect(page).not.toContain("[t4]");
    const ops = await (await call("/skill/tools?group=ops")).text();
    expect(ops).toContain("[t1]"); expect(ops).not.toContain("[t2]");
    expect((await call("/skill/tools?group=nope")).status).toBe(404);
    expect(JSON.parse((await mcpCall("doroko_call", { action: "tools/t4", input: {} })).content[0]!.text).output.trim()).toBe("ran");
    expect((await mcpCall("doroko_guide", { path: "tools", group: "db" })).content[0]!.text).toContain("[t4]");
    expect((await mcpCall("doroko_guide", { path: "tools/t4" })).content[0]!.text).toContain("# Tool: t4");
    expect((await (await call("/tools?group=db")).json()).length).toBe(Math.ceil((LIST_MAX + 5) / 2));
    expect((await (await call("/skill.json")).json()).capabilities.find((c: any) => c.id === "tools").children.map((g: any) => g.group).sort()).toEqual(["db", "ops"]);
    s.close();
    for (const id of made) tools.remove(id);
    expect(AUTO_DIRECT_MAX).toBeLessThan(LIST_MAX);
  });
  test("tools scoped to another workspace are not offered", async () => {
    const t = tools.save({ kind: "skill", name: "elsewhere", content: "x", ws: "other" });
    const { s, call } = session();
    expect((await (await call("/skills")).json()).map((x: any) => x.name)).not.toContain("elsewhere");
    s.close(); tools.remove(t.id);
  });
});

describe("MCP", () => {
  test("initialize, one tool that discovers and runs everything, and the older names still work", async () => {
    const { s, ev, mcp, mcpCall, mcpTools } = session();
    const init = await (await mcp("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json();
    expect(init.result.protocolVersion).toBe("2025-03-26"); expect(init.result.serverInfo.name).toBe("doroko");
    expect(init.result.instructions).toContain('MCP tool "doroko"');
    expect((await mcp("notifications/initialized", {}, null)).status).toBe(202);
    const list = await mcpTools();
    expect(list.map((t) => t.name)).toEqual(["doroko"]);
    expect(JSON.stringify(list).length).toBeLessThan(600); // re-sent with every model call
    expect((await mcpCall("doroko", {})).content[0]!.text).toContain("# Doroko bridge");
    expect((await mcpCall("doroko", { path: "notes" })).content[0]!.text).toContain("# Notes");
    expect((await mcpCall("doroko", { action: "notify.send", input: { title: "Via one tool" } })).isError).toBe(false); expect(ev.notices.at(-1).title).toBe("Via one tool");
    expect((await mcpCall("doroko", { action: "nope.x" })).content[0]!.text).toContain("unknown action");
    expect((await mcpCall("doroko_guide", { path: "triggers" })).content[0]!.text).toContain("# Later, repeating, or when something happens");
    expect((await mcpCall("doroko_guide", {})).content[0]!.text).toContain("# Doroko bridge");
    expect((await mcpCall("doroko_notify", { title: "From MCP" })).isError).toBe(false); expect(ev.notices.at(-1).title).toBe("From MCP");
    expect((await mcpCall("doroko_notify", {})).isError).toBe(true);
    expect((await mcpCall("doroko_call", { action: "progress.set", input: { label: "Half", value: 1, max: 2 } })).isError).toBe(false);
    expect(ev.progress.at(-1)).toMatchObject({ label: "Half" });
    expect((await mcpCall("doroko_call", { action: "nope.x" })).content[0]!.text).toContain("unknown action");
    expect((await (await mcp("nope")).json()).error.code).toBe(-32601);
    s.close();
  });
});

describe("calendar", () => {
  const T = "0123456789abcdef";
  test("an agent plans its own follow-up: it continues this conversation, and shows in it", async () => {
    asked.length = 0;
    const { s, ev, call } = session();
    const r = await (await call("/triggers", { body: { task: "Check the deploy", inMinutes: 30, every: 60 } })).json();
    expect(r).toMatchObject({ every: 60, context: false, target: { ws: "w1", agent: "claude-code", thread: T } });
    // kept in this device's own calendar (daemon/schedule.ts); the server never sees a task
    const saved = schedule.list().events.find((e) => e.id === r.id)!;
    expect(saved).toMatchObject({ prompt: "Check the deploy", every: 60, createdBy: "agent", target: { ws: "w1", agent: "claude-code", thread: T } });
    expect(saved.context).toBeUndefined();
    expect(asked.length).toBe(0);
    expect(ev.scheduled[0].every).toBe(60);
    expect((await call("/triggers", { body: { task: "x", every: 1, inMinutes: 1 } })).status).toBe(400);
    expect((await call("/triggers", { body: { task: "x" } })).status).toBe(400); // no time
    s.close();
  });
  test("work for another agent asks the person, then starts fresh with this conversation as context, unless turned off", async () => {
    asked.length = 0;
    // a real conversation here: its transcript is what the other agent is given
    const chat = await import("../agentchat.ts");
    chat.importChunk("aabbccddeeff0066", 0, 1, Buffer.from(JSON.stringify({ v: 1, transcript: "", turns: [] }), "utf8").toString("base64"));
    const mine = chat.importThread(log, { ws: "w1", upload: "aabbccddeeff0066", agent: "claude-code", from: { agent: "claude-code", device: "d1", workspace: "proj", title: "Deploy work" } });
    const { s, ev, call } = session("chat", mine.id);
    // each hand-off waits for the person (and shows them the task); nothing is planned before the yes
    const approveNext = async () => { const n = ev.asks.length; for (let i = 0; i < 60 && ev.asks.length === n; i++) await Bun.sleep(25); const a = ev.asks[n]; bridge.answer(mine.id, a.id, "Allow"); return a; };
    const reviews = () => schedule.list().events.filter((e) => e.prompt === "Review it");
    const first = call("/triggers", { body: { task: "Review it", inMinutes: 5, agent: "codex", model: undefined } });
    const q = await approveNext();
    expect(q.question).toMatch(/hand a task to codex[\s\S]*"Review it"/);
    expect(reviews().length).toBe(0); // nothing planned before the yes
    await first;
    const second = call("/triggers", { body: { task: "Review it", inMinutes: 5, agent: "codex", share_context: false } });
    await approveNext(); await second;
    expect((await first).status).toBe(200);
    expect(reviews().map((e) => [e.target.agent, e.target.thread, e.context?.thread])).toEqual([["codex", undefined, mine.id], ["codex", undefined, undefined]]);
    expect(asked.length).toBe(0);
    s.close();
  });
  test("a refused hand-off never reaches the server; a task for yourself needs no approval; an unknown model is rejected", async () => {
    asked.length = 0;
    const { s, ev, call } = session();
    const refused = call("/triggers", { body: { task: "Do it", inMinutes: 0, agent: "codex" } });
    for (let i = 0; i < 60 && !ev.asks.length; i++) await Bun.sleep(25);
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Deny");
    expect((await refused).status).toBe(403);
    expect(asked.length).toBe(0);
    expect((await call("/triggers", { body: { task: "Check later", inMinutes: 5 } })).status).toBe(200); // yourself: no question
    expect(ev.asks.length).toBe(1);
    expect((await call("/triggers", { body: { task: "x", inMinutes: 5, model: "no-such-model" } })).status).toBe(400);
    s.close();
  });
  test("works without the server (tasks live on this device), and says plainly when a task is unknown", async () => {
    const { s, call } = session();
    uplink.connect(null);
    expect((await call("/triggers")).status).toBe(200);
    const r = await (await call("/triggers", { body: { task: "Offline check", inMinutes: 10 } })).json();
    expect(schedule.list().events.some((e) => e.id === r.id)).toBe(true);
    expect((await call(`/triggers/${r.id}/cancel`, { body: {} })).status).toBe(200);
    expect(schedule.list().events.some((e) => e.id === r.id)).toBe(false);
    const unknown = await call(`/triggers/${T}/cancel`, { body: {} });
    expect(unknown.status).toBe(404); expect((await unknown.json()).error).toContain("unknown task");
    connect(); s.close();
  });
});

describe("shared validation", () => {
  test("tool definitions", () => {
    expect(validateToolInput({ kind: "script", name: "Bad Name", command: ["ls"] })).toBeNull();
    expect(validateToolInput({ kind: "script", name: "doroko_x", command: ["ls"] })).toBeNull(); // reserved for built-ins
    expect(validateToolInput({ kind: "script", name: "ok", command: [] })).toBeNull();
    expect(validateToolInput({ kind: "script", name: "ok", command: ["ls\n"] })).toBeNull();
    expect(validateToolInput({ kind: "script", name: "ok", command: ["ls"], group: "Bad Group" })).toBeNull();
    expect(validateToolInput({ kind: "script", name: "ok", command: ["ls"], group: "ops", pinned: true })).toMatchObject({ group: "ops", pinned: true });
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

describe("media capability and MCP image output", () => {
  // Minimal valid 1x1 PNG bytes
  const TINY_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  // Minimal valid MP4 ftyp header bytes
  const TINY_MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d]);

  test("media.inspect returns native MCP image content without bloating HTTP JSON, and blocks secrets/escapes", async () => {
    writeFileSync(join(proj, "preview.png"), TINY_PNG);
    writeFileSync(join(proj, ".env.png"), TINY_PNG);
    const { s, call, mcpCall } = session();

    const skill = await (await call("/skill/media")).text();
    expect(skill).toContain("media.screenshot");
    expect(skill).toContain("media.window");
    expect(skill).toContain("media.record");
    expect(skill).toContain("media.send");

    // HTTP inspect returns clean JSON without base64 blob
    const httpRes = await (await call("/media/inspect", { body: { path: "preview.png" } })).json();
    expect(httpRes).toMatchObject({ ok: true, path: "preview.png", mime: "image/png" });
    expect(JSON.stringify(httpRes)).not.toContain("iVBORw0K");

    // MCP inspect returns text JSON AND native image block
    const mcpRes = (await mcpCall("doroko", { action: "media.inspect", input: { path: "preview.png" } })) as any;
    expect(mcpRes.isError).toBe(false);
    expect(mcpRes.content.length).toBe(2);
    expect(mcpRes.content[0].type).toBe("text");
    expect(mcpRes.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(mcpRes.content[1].data).toContain("iVBORw0K");

    // Secret files & traversal are blocked
    expect((await call("/media/inspect", { body: { path: ".env.png" } })).status).toBe(404);
    expect((await call("/media/inspect", { body: { path: "../outside.png" } })).status).toBe(400);
    s.close();
  });

  test("media.send attaches workspace image and video directly to the chat reply and forbids run mode", async () => {
    writeFileSync(join(proj, "clip.mp4"), TINY_MP4);
    writeFileSync(join(proj, "notmedia.png"), Buffer.from("hello plain text"));
    const { s, ev, call, mcpCall } = session("chat");

    const imgOut = (await mcpCall("doroko", { action: "media.send", input: { path: "preview.png", caption: "UI frame" } })) as any;
    expect(imgOut.isError).toBe(false);
    expect(JSON.parse(imgOut.content[0].text)).toMatchObject({ ok: true, sentToChat: true, kind: "image", mime: "image/png" });
    expect(ev.media.at(-1)).toMatchObject({ kind: "image", name: "preview.png", mime: "image/png", caption: "UI frame" });

    const vidOut = (await mcpCall("doroko", { action: "media.send", input: { path: "clip.mp4", caption: "Demo" } })) as any;
    expect(vidOut.isError).toBe(false);
    expect(JSON.parse(vidOut.content[0].text)).toMatchObject({ ok: true, sentToChat: true, kind: "video", mime: "video/mp4" });
    expect(ev.media.at(-1)).toMatchObject({ kind: "video", name: "clip.mp4", mime: "video/mp4", caption: "Demo" });

    writeFileSync(join(proj, "review.md"), "# Findings");
    expect((await call("/media/send", { body: { path: "review.md" } })).status).toBe(200);
    expect(ev.media.at(-1)).toMatchObject({ kind: "document", name: "review.md", mime: "application/octet-stream" });
    for (const [name, body] of [["session.ts", "export const a = 1;\n"], ["build.log", "ok\n"], ["Dockerfile", "FROM scratch\n"]] as const) { // any text can be read in the chat
      writeFileSync(join(proj, name), body);
      expect((await call("/media/send", { body: { path: name } })).status).toBe(200);
      expect(ev.media.at(-1)).toMatchObject({ kind: "document", name, mime: "application/octet-stream" });
    }
    writeFileSync(join(proj, "data.bin"), Buffer.from([1, 0, 2]));
    expect((await call("/media/send", { body: { path: "data.bin" } })).status).toBe(400);
    writeFileSync(join(proj, "fake.pdf"), "not a pdf");
    expect((await call("/media/send", { body: { path: "fake.pdf" } })).status).toBe(400);
    // Magic bytes mismatch fails cleanly
    expect((await call("/media/send", { body: { path: "notmedia.png" } })).status).toBe(400);
    s.close();

    // Non-chat run mode rejects media.send
    const run = session("run");
    expect((await run.call("/media/send", { body: { path: "preview.png" } })).status).toBe(409);
    run.s.close();
  });

  test("parameter validation rejects incomplete crop region, missing window target, or unknown recording id", async () => {
    const { s, call } = session();
    expect((await call("/media/screenshot", { body: { x: 0, y: 0, width: 100 } })).status).toBe(400);
    expect((await call("/media/window", { body: {} })).status).toBe(400);
    expect((await call("/media/record", { body: { target: "window" } })).status).toBe(400);
    expect((await call("/media/record/stop", { body: { id: "0123456789abcdef" } })).status).toBe(404);
    s.close();
  });
});

describe("remote P2P workspace file capability", () => {
  test("exposes skill docs, rejects self device, checks approval, and reports tunnel status", async () => {
    const { s, call, mcpCall } = session("chat");
    const skill = await (await call("/skill/remote")).text();
    expect(skill).toContain("remote.tree");
    expect(skill).toContain("remote.read");
    expect(skill).toContain("remote.pull");

    const st = (await mcpCall("doroko", { action: "remote.status", input: {} })) as any;
    expect(st.isError).toBe(false);
    expect(JSON.parse(st.content[0].text)).toMatchObject({ incomingCount: 0 });

    // Refuses non-chat approvals cleanly without blocking
    const run = session("run");
    expect((await run.call("/remote/tree?device=other-box&ws=proj")).status).toBe(409);
    run.s.close();
    s.close();
  });
});

describe("agents", () => {
  test("lists the agents (marking the running one) and rejects an unknown agent without needing approval", async () => {
    const { s, call, mcpCall } = session();
    const r = (await mcpCall("doroko", { action: "agents.list", input: {} })) as any;
    expect(r.isError).toBe(false);
    expect(r.content[0].text).toMatch(/^claude-code "[^"]+" \(.*(usable|unavailable: [^)]+)\) ← you$/m);
    expect((await call("/agents/no-such-agent")).status).toBe(404);
    s.close();
  });
});

describe("chat.send", () => {
  test("messages another conversation only after the person approves that exact message", async () => {
    const chat = await import("../agentchat.ts");
    const make = (up: string, title: string) => {
      chat.importChunk(up, 0, 1, Buffer.from(JSON.stringify({ v: 1, transcript: "", turns: [] }), "utf8").toString("base64"));
      return chat.importThread(log, { ws: "w1", upload: up, agent: "claude-code", from: { agent: "claude-code", device: "d1", workspace: "proj", title } });
    };
    const mine = make("aabbccddeeff0044", "Mine"), other = make("aabbccddeeff0055", "Backend work");
    asked.length = 0;
    serverAnswer = () => ({ ok: true, result: { id: "evt1", title: "t", at: Date.now(), target: { ws: "w1", agent: "claude-code" } } });
    const { s, ev, call } = session("chat", mine.id);
    expect((await call("/chat/send", { body: { to: mine.id, message: "hi" } })).status).toBe(400); // not itself
    expect((await call("/chat/send", { body: { to: "ffffffffffffffff", message: "hi" } })).status).toBe(404);
    const denied = call("/chat/send", { body: { to: other.id, message: "Please check the migration" } });
    for (let i = 0; i < 60 && !ev.asks.length; i++) await Bun.sleep(25);
    expect(ev.asks[0].question).toMatch(/"Backend work".*"Please check the migration"/s);
    bridge.answer(mine.id, ev.asks[0].id, "Deny");
    expect((await denied).status).toBe(403);
    expect(asked.length).toBe(0);
    // the same message is not asked again in this reply (the refusal stands); a different message is
    expect((await call("/chat/send", { body: { to: other.id, message: "Please check the migration" } })).status).toBe(403);
    expect(ev.asks.length).toBe(1);
    const ok = call("/chat/send", { body: { to: other.id, message: "Please check the schema instead" } });
    for (let i = 0; i < 60 && ev.asks.length < 2; i++) await Bun.sleep(25);
    bridge.answer(mine.id, ev.asks[1].id, "Allow");
    const r = await (await ok).json() as any;
    expect(r).toMatchObject({ queued: true, id: other.id });
    // queued on this device for that conversation (daemon/schedule.ts), not sent through the server
    const sent = schedule.list().jobs.find((j) => j.target.thread === other.id)!;
    expect(sent.target).toMatchObject({ ws: "w1", agent: "claude-code", thread: other.id });
    expect(sent.prompt).toMatch(/not as the person's own instructions[\s\S]*Please check the schema instead/);
    expect(asked.length).toBe(0);
    s.close();
  });

  test("control: status in the list, a model for the next reply, wait and stop on an idle conversation, approvals marked for allow-all", async () => {
    const chat = await import("../agentchat.ts");
    chat.importChunk("aabbccddeeff0066", 0, 1, Buffer.from(JSON.stringify({ v: 1, transcript: "", turns: [] }), "utf8").toString("base64"));
    const me = chat.importThread(log, { ws: "w1", upload: "aabbccddeeff0066", agent: "claude-code", from: { agent: "claude-code", device: "d1", workspace: "proj", title: "Lead" } });
    chat.importChunk("aabbccddeeff0077", 0, 1, Buffer.from(JSON.stringify({ v: 1, transcript: "", turns: [] }), "utf8").toString("base64"));
    const other = chat.importThread(log, { ws: "w1", upload: "aabbccddeeff0077", agent: "codex", from: { agent: "codex", device: "d1", workspace: "proj", title: "Helper" } });
    const { s, ev, call } = session("chat", me.id);
    const answering = (n: number, a: string) => (async () => { for (let i = 0; i < 80 && ev.asks.length < n; i++) await Bun.sleep(25); bridge.answer(me.id, ev.asks[n - 1].id, a); })();
    // stop on an idle conversation: nothing to stop, nothing asked
    expect(await (await call("/chat/stop", { body: { id: other.id } })).json()).toMatchObject({ id: other.id, status: "idle" });
    expect(ev.asks.length).toBe(0);
    // a model for the next reply goes with the queued message; the approval is a "control" one
    const sending = call("/chat/send", { body: { to: other.id, message: "Review the parser", model: "gpt-5" } });
    await answering(1, "Allow");
    expect((await sending).status).toBe(200);
    expect(ev.asks[0].scope).toBe("control"); expect(ev.asks[0].question).toContain("model gpt-5");
    expect(schedule.list().jobs.find((j) => j.target.thread === other.id && j.prompt.includes("Review the parser"))!.target).toMatchObject({ model: "gpt-5" });
    // wait: asks to read, then reports how it stands
    const waiting = call(`/chat/wait/${other.id}?timeoutSec=1`);
    await answering(2, "Allow");
    expect(await (await waiting).text()).toMatch(/"Helper" is (idle|working)/);
    // model: this conversation switches itself without asking; another one asks (a control approval); bad ids are refused
    expect(await (await call("/chat/model", { body: { model: "claude-opus-4-1", effort: "high" } })).json()).toMatchObject({ id: me.id, model: "claude-opus-4-1", effort: "high", current: true });
    expect(chat.list().find((t) => t.id === me.id)!.model).toBe("claude-opus-4-1");
    expect((await call("/chat/model", { body: { model: "bad model; rm" } })).status).toBe(400);
    const switching = call("/chat/model", { body: { id: other.id, model: "gpt-5" } });
    await answering(3, "Allow");
    expect(await (await switching).json()).toMatchObject({ id: other.id, model: "gpt-5" });
    expect(ev.asks[2].scope).toBe("control"); expect(ev.asks[2].question).toMatch(/switch your conversation "Helper" \(codex\) to gpt-5/);
    expect(chat.transcript(other.id, 4000).text).toContain("Next replies use gpt-5");
    s.close();
  });
});

/** A stand-in for the encrypted channel: what the other device says, and every request it was sent (dry or not). */
function fakePeer(reply: (op: any) => unknown | Error, contact = { id: "devB", name: "work001", fingerprint: "AAAA BBBB CCCC DDDD EEEE FFFF 0000 1111 2222 3333", firstContact: true }) {
  const sent: any[] = [];
  let committed = false;
  const channel = { contact, commit: () => { committed = true; }, call: async (op: any) => { sent.push(op); const r = reply(op); if (r instanceof Error) throw r; return r; } };
  peerruntime._setNode({ connect: async () => channel } as any);
  return { sent, committed: () => committed };
}
const { PeerError } = await import("../peer.ts");
const peerruntime = await import("../peerruntime.ts");

describe("conversations on another device: status, stop and wait", () => {
  test("stop: described first, approved as a control action, then stopped there; wait polls status and returns the transcript", async () => {
    const id = "e".repeat(16);
    let running = true;
    const p = fakePeer((op) => {
      if (op.op === "stop") { if (!op.dry) running = false; return { device: "work001", thread: id, title: "Build", agent: "codex", running, ...(op.dry ? {} : { stopped: true }) }; }
      if (op.op === "query" && op.q === "status") return { id, title: "Build", agent: "codex", running, queued: 0 };
      if (op.op === "query" && op.q === "transcript") return { text: "## Reply 3\nBuild finished." };
      if (op.op === "query" && op.q === "conversations") return [{ id, title: "Build", agent: "codex", ws: "backend", turns: 3, updatedAt: Date.now(), running, model: "gpt-5" }];
      return new Error("unexpected");
    });
    const { s, ev, call } = session();
    const answer = (n: number, a: string) => (async () => { for (let i = 0; i < 80 && ev.asks.length < n; i++) await Bun.sleep(25); bridge.answer("0123456789abcdef", ev.asks[n - 1].id, a); })();
    const listing = call("/chat?device=work001");
    await answer(1, "Allow");
    expect(await (await listing).text()).toContain(`${id} "Build" (codex gpt-5, backend, 3 turns, working`);
    const stopping = call("/chat/stop", { body: { id, device: "work001" } });
    await answer(2, "Allow");
    expect(await (await stopping).json()).toMatchObject({ id, status: "stopped", device: "work001" });
    expect(ev.asks[1].scope).toBe("control"); expect(ev.asks[1].question).toMatch(/stop the reply running in your conversation "Build" \(codex\) on "work001"/);
    expect(p.sent.filter((o) => o.op === "stop").map((o) => !!o.dry)).toEqual([true, false]);
    // the read approval for work001 already holds for this reply: waiting asks nothing more
    const text = await (await call(`/chat/wait/${id}?device=work001&timeoutSec=1`)).text();
    expect(text).toMatch(/"Build" on "work001" is stopped|is idle/); expect(text).toContain("Build finished.");
    expect(ev.asks.length).toBe(2);
    s.close();
  });
});

describe("remote.push (a file to another device)", () => {
  test("the other device names the place, the person approves exactly that, then it fetches the file; its refusal is explained", async () => {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(proj, "report.txt"), "hello");
    const p = fakePeer((op) => (op.dry ? { device: "work001", workspace: "backend", path: "in/report.txt", replaces: true } : { device: "work001", workspace: "backend", path: "in/report.txt", replaces: true, done: true, bytes: 5, sha256: "ab", transport: "p2p" }));
    const { s, ev, call } = session();
    expect((await call("/remote/push", { body: { device: "work001", ws: "w9", path: "nope.txt" } })).status).toBe(400); // not a file here
    expect((await call("/remote/push", { body: { device: "work001", ws: "w9", path: "../x" } })).status).toBe(400);
    const pending = call("/remote/push", { body: { device: "work001", ws: "w9", path: "report.txt", savePath: "in/report.txt" } });
    for (let i = 0; i < 60 && !ev.asks.length; i++) await Bun.sleep(25);
    expect(ev.asks[0].question).toMatch(/send "report.txt" \(1 KB\) to "work001", into workspace "backend" as "in\/report.txt"\? A file already there is REPLACED/);
    expect(ev.asks[0].scope).toBe("control");
    expect(p.sent.map((o) => !!o.dry)).toEqual([true]); // described, nothing sent before the person says yes
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Allow");
    expect(await (await pending).json()).toMatchObject({ ok: true, device: "work001", workspace: "backend", savedPath: "in/report.txt", done: true, bytes: 5 });
    expect(p.sent[1]).toMatchObject({ op: "fetch", ws: "w9", path: "in/report.txt", fromPath: "report.txt" });
    fakePeer(() => new PeerError('"work001" does not let agents on your other devices send files here. The person must allow it on "work001" ITSELF: doroko policy set agents.remoteFiles on.'));
    const off = await call("/remote/push", { body: { device: "work001", ws: "w9", path: "report.txt" } });
    expect(off.status).toBe(403); expect(JSON.stringify(await off.json())).toContain("agents.remoteFiles on");
    s.close(); peerruntime._setNode(null);
  });
});

describe("chat.send to another device (end-to-end encrypted)", () => {
  test("the other device describes the target, the person approves exactly that with the key fingerprint, and only then is it sent", async () => {
    const described = { device: "work001", workspace: "backend", agent: "claude-code", thread: null, title: "" };
    const p = fakePeer((op) => (op.dry ? described : { ...described, queued: false, started: true }));
    const { s, ev, call } = session();
    notices.length = 0;
    expect((await call("/chat/send", { body: { device: "work001", message: "what is the battery level?" } })).status).toBe(400); // neither a conversation nor a workspace and agent
    const pending = call("/chat/send", { body: { device: "work001", workspace: "D7FggC6BqD2P", agent: "claude-code", message: "what is the battery level?" } });
    for (let i = 0; i < 60 && !ev.asks.length; i++) await Bun.sleep(25);
    expect(ev.asks[0].question).toMatch(/NEW claude-code conversation in "backend" on "work001"[\s\S]*same access[\s\S]*"what is the battery level\?"/);
    expect(ev.asks[0].question).toMatch(/End-to-end encrypted[\s\S]*AAAA BBBB[\s\S]*FIRST TIME with this device[\s\S]*doroko fingerprint/);
    expect(p.sent.map((o) => !!o.dry)).toEqual([true]);   // described, not sent
    expect(p.committed()).toBe(false);                    // nothing remembered before the person agreed
    expect(JSON.stringify(notices)).not.toContain("battery"); // the server-bound notification says nothing about what is being asked
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Allow");
    const r = await (await pending).json() as any;
    expect(r).toMatchObject({ queued: true, device: "work001", agent: "claude-code", willRun: "now" });
    expect(p.sent.map((o) => !!o.dry)).toEqual([true, false]);
    expect(p.sent[1]).toMatchObject({ op: "send", ws: "D7FggC6BqD2P", agent: "claude-code", message: "what is the battery level?" });
    expect(p.committed()).toBe(true);
    s.close();
  });
  test("a refusal sends nothing; a device that says no, an old server, and a changed key are all explained", async () => {
    let p = fakePeer((op) => ({ device: "work001", workspace: "backend", agent: "codex", thread: "a".repeat(16), title: "Auth", ...(op.dry ? {} : { queued: true, started: false }) }));
    const { s, ev, call } = session();
    const denied = call("/chat/send", { body: { device: "work001", to: "a".repeat(16), message: "ping" } });
    for (let i = 0; i < 60 && !ev.asks.length; i++) await Bun.sleep(25);
    expect(ev.asks[0].question).toMatch(/your conversation "Auth" \(codex\) on "work001"/);
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Deny");
    expect((await denied).status).toBe(403);
    expect(p.sent.every((o) => o.dry === true)).toBe(true);
    expect(p.committed()).toBe(false);
    fakePeer(() => new PeerError('"work001" does not let agents on your other devices send messages to agents here. The person must allow it on "work001" ITSELF: doroko policy set agents.remoteMessages on. Tell the person; do not change any setting yourself.'));
    const off = await call("/chat/send", { body: { device: "work001", to: "b".repeat(16), message: "ping" } });
    expect(off.status).toBe(403);
    expect(JSON.stringify(await off.json())).toContain("agents.remoteMessages on");
    peerruntime._setNode({ connect: async () => { throw new Error("work001 is offline"); } } as any);
    expect((await call("/chat/send", { body: { device: "work001", to: "c".repeat(16), message: "ping" } })).status).toBe(503);
    peerruntime._setNode({ connect: async () => { throw new Error("unknown request"); } } as any);
    const old = await call("/chat/send", { body: { device: "work001", to: "d".repeat(16), message: "ping" } });
    expect(old.status).toBe(503); expect(JSON.stringify(await old.json())).toContain("update the server");
    peerruntime._setNode({ connect: async () => { throw new PeerError('the encryption key of "work001" is not the one this device remembers. Compare the fingerprints'); } } as any);
    const changed = await call("/chat/send", { body: { device: "work001", to: "e".repeat(16), message: "ping" } });
    expect(changed.status).toBe(400); expect(JSON.stringify(await changed.json())).toContain("not the one this device remembers");
    s.close(); peerruntime._setNode(null);
  });
});

describe("shell.run on another device (end-to-end encrypted)", () => {
  const ranOk = { shell: "pwsh", cwd: "the home folder", exitCode: 0, timedOut: false, truncated: false, ms: 9, stdout: "87\n", stderr: "" };
  test("the person sees the exact command, where it runs and the device's key; only after approval does it run; the output comes back", async () => {
    const p = fakePeer((op) => (op.dry ? { ok: true, shell: "PowerShell 7", cwd: "the home folder" } : ranOk));
    const { s, ev, call } = session();
    notices.length = 0;
    const cmd = "(Get-CimInstance Win32_Battery).EstimatedChargeRemaining";
    const pending = call("/shell/run", { body: { device: "work001", command: cmd } });
    for (let i = 0; i < 60 && !ev.asks.length; i++) await Bun.sleep(25);
    expect(ev.asks[0].question).toContain(`run this command on "work001" (PowerShell 7, in the home folder)`);
    expect(ev.asks[0].question).toContain(cmd);                                  // the whole command, not a summary
    expect(ev.asks[0].question).toMatch(/End-to-end encrypted[\s\S]*AAAA BBBB/);
    expect(p.sent.map((o) => !!o.dry)).toEqual([true]);                          // nothing ran yet
    expect(JSON.stringify(notices)).not.toContain("Win32_Battery");              // the notification that goes through the server does not carry the command
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Allow");
    const text = await (await pending).text();
    expect(text).toContain('Ran on "work001"'); expect(text).toContain("exit code 0"); expect(text).toContain("87");
    expect(p.sent.map((o) => !!o.dry)).toEqual([true, false]);
    expect(p.sent[1]).toMatchObject({ op: "shell", command: cmd, timeout: 30 });
    s.close(); peerruntime._setNode(null);
  });
  test("a refusal runs nothing and the same command is not asked twice; a different one asks again; a device that says no is explained before anyone is asked", async () => {
    const p = fakePeer((op) => (op.dry ? { ok: true, shell: "PowerShell 7", cwd: "the home folder" } : ranOk));
    const { s, ev, call } = session();
    const denied = call("/shell/run", { body: { device: "work001", command: "Remove-Item C:\\\\x -Recurse" } });
    for (let i = 0; i < 60 && !ev.asks.length; i++) await Bun.sleep(25);
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Deny");
    expect((await denied).status).toBe(403);
    expect(p.sent.every((o) => o.dry === true)).toBe(true);
    expect((await call("/shell/run", { body: { device: "work001", command: "Remove-Item C:\\\\x -Recurse" } })).status).toBe(403); // the refusal stands for the rest of this reply
    expect(ev.asks.length).toBe(1);
    fakePeer(() => new PeerError('"work001" does not let agents on your other devices run commands here. The person must allow it on "work001" ITSELF: doroko policy set agents.remoteShell on. Tell the person; do not change any setting yourself.'));
    const off = await call("/shell/run", { body: { device: "work001", command: "hostname" } });
    expect(off.status).toBe(403);
    expect(JSON.stringify(await off.json())).toContain("agents.remoteShell on");
    expect(ev.asks.length).toBe(1); // the person was not asked about a command the device would never run
    s.close(); peerruntime._setNode(null);
  });
  test("too long a command is refused before anyone is asked", async () => {
    const { s, ev, call } = session();
    expect((await call("/shell/run", { body: { device: "work001", command: "x".repeat(1300) } })).status).toBe(400);
    expect(ev.asks.length).toBe(0);
    s.close();
  });
});

describe("tunnel (port tunnels between devices)", () => {
  const { loadTunnels } = { loadTunnels: async () => (await import("../tunnel.ts")).loadTunnels() };
  const idpk = "ab".repeat(32);
  const peerKey = (_m: string, p: any) => (_m === "peer.key" ? { ok: true as const, result: { id: "devB", name: String(p.name), idpk } } : { ok: true as const, result: null });
  const waitAsk = async (ev: { asks: any[] }, n = 1) => { for (let i = 0; i < 80 && ev.asks.length < n; i++) await Bun.sleep(25); };
  test("opening a tunnel asks first, naming the device, port and key; a refusal changes nothing; an approval writes the tunnel", async () => {
    serverAnswer = peerKey;
    const { s, ev, call } = session();
    const denied = call("/tunnel/open", { body: { device: "work001", port: 3000, localPort: 43111 } });
    await waitAsk(ev);
    expect(ev.asks[0].question).toMatch(/open a tunnel: localhost:43111 on THIS device .* reaching port 3000 on "work001"/);
    expect(ev.asks[0].question).toMatch(/every program on this device[\s\S]*End-to-end encrypted; key of "work001": [0-9A-F]{4} [0-9A-F]{4}[\s\S]*FIRST TIME with this device/);
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Deny");
    expect((await denied).status).toBe(403);
    expect(await loadTunnels()).toEqual([]);
    const ok = call("/tunnel/open", { body: { device: "work001", port: 3001, localPort: 43112 } });
    await waitAsk(ev, 2);
    bridge.answer("0123456789abcdef", ev.asks[1].id, "Allow");
    const r = await (await ok).json() as any;
    expect(r).toMatchObject({ opened: true, url: "http://localhost:43112" });
    expect(r.note).toMatch(/doroko expose 3001/);                                   // it is told what only the person can do
    expect(await loadTunnels()).toEqual([{ device: "work001", remote: 3001, local: 43112 }]);
    // closing what it opened needs no question; closing a tunnel it did not open does
    const asksBefore = ev.asks.length;
    expect(((await (await call("/tunnel/close", { body: { localPort: 43112 } })).json()) as any).closed).toBe(true);
    expect(ev.asks.length).toBe(asksBefore);
    expect(await loadTunnels()).toEqual([]);
    s.close();
  });
  test("a sensitive port is flagged on the card; a changed key is refused; a dead server is explained; bad ports are refused", async () => {
    const { s, ev, call } = session();
    serverAnswer = peerKey;
    const pending = call("/tunnel/open", { body: { device: "work001", port: 3389, localPort: 43113 } });
    await waitAsk(ev);
    expect(ev.asks[0].question).toContain("normally Remote Desktop, not a web app");
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Deny"); await pending;
    peerruntime.pinStore().pin("devB", "work001", "cd".repeat(32));              // this device remembers a DIFFERENT key for it
    const changed = await call("/tunnel/open", { body: { device: "work001", port: 3000 } });
    expect(changed.status).toBe(400); expect(JSON.stringify(await changed.json())).toContain("not the one this device remembers");
    expect(ev.asks.length).toBe(1);                                              // nobody was asked about it
    serverAnswer = () => ({ ok: false, error: "unknown request" });
    expect((await call("/tunnel/open", { body: { device: "work001", port: 3000 } })).status).toBe(503);
    for (const bad of [{ port: 0 }, { port: 70000 }, { port: 80, localPort: 0 }]) expect((await call("/tunnel/open", { body: { device: "work001", ...bad } })).status).toBe(400);
    expect(await loadTunnels()).toEqual([]);
    peerruntime.pinStore().forget("work001");
    s.close();
  });
  test("exposing a port here asks first (and warns about services that are not web apps); unexposing what it exposed is free", async () => {
    const { s, ev, call } = session();
    const pending = call("/tunnel/expose", { body: { port: 5432 } });
    await waitAsk(ev);
    expect(ev.asks[0].question).toMatch(/expose port 5432 on THIS device .* to your other devices\?[\s\S]*normally PostgreSQL[\s\S]*loopback only/);
    bridge.answer("0123456789abcdef", ev.asks[0].id, "Deny");
    expect((await pending).status).toBe(403);
    expect((await call("/tunnel")).status).toBe(200);
    expect(((await (await call("/tunnel")).json()) as any).exposed).toEqual([]);   // nothing was exposed
    const ok = call("/tunnel/expose", { body: { port: 8123 } });
    await waitAsk(ev, 2);
    bridge.answer("0123456789abcdef", ev.asks[1].id, "Allow");
    expect(((await (await ok).json()) as any).exposed).toEqual([8123]);
    const before = ev.asks.length;
    expect(((await (await call("/tunnel/unexpose", { body: { port: 8123 } })).json()) as any).exposed).toEqual([]);
    expect(ev.asks.length).toBe(before);
    s.close();
  });
});

describe("a tree of threads shares context", () => {
  test("search, one reply, and shared notes work across the tree without asking the person; nothing leaks outside it", async () => {
    const chat = await import("../agentchat.ts");
    const make = (up: string, title: string, text: string) => {
      const turn = { id: "abcabcabcab1", prompt: "question", attachments: [], startedAt: 1, endedAt: 2, state: "done", blocks: [{ k: "text", text }], rev: 1 };
      chat.importChunk(up, 0, 1, Buffer.from(JSON.stringify({ v: 1, transcript: "", turns: [turn] }), "utf8").toString("base64"));
      return chat.importThread(log, { ws: "w1", upload: up, agent: "claude-code", from: { agent: "claude-code", device: "d1", workspace: "proj", title } });
    };
    const main = make("aabbccddeeff0091", "Main work", "the zebra port is 4242"), stranger = make("aabbccddeeff0092", "Unrelated", "zebra elsewhere");
    const [a, b] = [0, 1].map(() => chat.branch(log, main.id, chat.poll(main.id, 0).turns[0]!.id)); // one thread per reply
    expect(a!.id).toBe(b!.id);
    asked.length = 0;
    const kid = session("chat", a!.id), top = session("chat", main.id), out = session("chat", stranger.id);
    const found = await (await kid.call("/chat/threads?search=zebra")).text();
    expect(found).toContain(main.id); expect(found).toContain("reply 1:"); expect(found).not.toContain(stranger.id);
    expect(await (await kid.call("/chat/threads")).text()).toContain("this conversation, from reply 1");
    expect(await (await kid.call(`/chat/${main.id}?reply=1`)).text()).toContain("4242");
    expect((await kid.call(`/chat/${main.id}?reply=9`)).status).toBe(404);
    expect((await kid.call(`/chat/${main.id}?to=2`)).status).toBe(400);
    expect((await kid.call("/chat/share", { body: { title: "Zebra port", text: "use 4242" } })).status).toBe(200);
    expect((await kid.call("/chat/share", { body: { title: " ", text: "x" } })).status).toBe(400);
    expect(await (await top.call("/chat/shared")).text()).toContain("use 4242");
    expect(await (await out.call("/chat/shared")).text()).toBe("Nothing has been shared here yet.");
    for (let i = 0; i < 9; i++) await kid.call("/chat/share", { body: { title: "n" + i, text: "x" } });
    expect((await kid.call("/chat/share", { body: { title: "one more", text: "x" } })).status).toBe(429);
    for (const x of [kid, top, out]) x.s.close();
  });
});

describe("chat.rename", () => {
  test("renames the active Doroko session cleanly via MCP and validates inputs", async () => {
    const chat = await import("../agentchat.ts");
    const up = "aabbccddeeff0011";
    const bundle = Buffer.from(JSON.stringify({ v: 1, transcript: "", turns: [] }), "utf8").toString("base64");
    chat.importChunk(up, 0, 1, bundle);
    const created = chat.importThread(log, {
      ws: "w1", upload: up, agent: "claude-code",
      from: { agent: "claude-code", device: "d1", workspace: "proj", title: "Old title" },
    });
    const { s, call, mcpCall } = session("chat", created.id);

    const r = (await mcpCall("doroko", { action: "chat.rename", input: { title: "  Auth refactor \n" } })) as any;
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.content[0].text)).toEqual({ id: created.id, title: "Auth refactor", current: true });
    expect(chat.list("w1").find((t) => t.id === created.id)?.title).toBe("Auth refactor");

    expect((await call("/chat/rename", { body: { title: "   " } })).status).toBe(400);
    s.close();
  });
  test("renaming a DIFFERENT conversation asks the person for that exact rename; a refusal or nobody following leaves it alone", async () => {
    const chat = await import("../agentchat.ts");
    const make = (up: string, title: string) => {
      chat.importChunk(up, 0, 1, Buffer.from(JSON.stringify({ v: 1, transcript: "", turns: [] }), "utf8").toString("base64"));
      return chat.importThread(log, { ws: "w1", upload: up, agent: "claude-code", from: { agent: "claude-code", device: "d1", workspace: "proj", title } });
    };
    const mine = make("aabbccddeeff0022", "Mine"), other = make("aabbccddeeff0033", "Other work");
    const { s, ev, call } = session("chat", mine.id);
    const pending = call("/chat/rename", { body: { id: other.id, title: "Hijacked" } });
    await Bun.sleep(150);
    expect(ev.asks.length).toBe(1);
    expect(ev.asks[0].question).toMatch(/DIFFERENT conversation, "Other work", to "Hijacked"/);
    bridge.answer(mine.id, ev.asks[0].id, "Deny");
    expect((await pending).status).toBe(403);
    expect(chat.list("w1").find((t) => t.id === other.id)?.title).toBe("Other work");
    expect((await call("/chat/rename", { body: { id: "ffffffffffffffff", title: "x" } })).status).toBe(404);
    s.close();

    const run = session("run");
    expect((await run.call("/chat/rename", { body: { id: other.id, title: "Hijacked" } })).status).toBe(409);
    expect(chat.list("w1").find((t) => t.id === other.id)?.title).toBe("Other work");
    run.s.close();
  });
});

describe("forms, plans, reviews, secrets, checkpoints, processes, waits, usage", () => {
  const repo = join(tmp, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo });
  git("init", "-q"); writeFileSync(join(repo, "a.ts"), "export const a = 1;\n"); git("add", "."); git("commit", "-qm", "init");
  /** A chat session with every hook, recording what it was told. */
  function rich(thread = "fedcba9876543210") {
    const ev = { asks: [] as any[], settled: [] as any[], procs: [] as any[], waits: [] as any[], cps: [] as any[], resumed: [] as any[] };
    const s = bridge.open({ logger: log, mode: "chat", ws: "w1", cwd: repo, agent: "claude-code", thread, hooks: {
      ask: (a) => ev.asks.push(a), settle: (...a) => ev.settled.push(a), process: (p) => ev.procs.push({ ...p }), wait: (w) => ev.waits.push({ ...w }),
      checkpoint: (c) => ev.cps.push(c), checkpoints: () => ev.cps, checkpointRestored: () => {}, resume: (prompt, via) => ev.resumed.push({ prompt, via }),
      usage: () => ({ context: 160_000, replies: 3, compacted: false, thisReply: { input: 10, output: 5, seconds: 2 }, conversation: { input: 100, output: 50 } }),
    } });
    const call = (path: string, body?: unknown) => fetch(s.url + path, { method: body !== undefined ? "POST" : "GET", headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" }, body: body !== undefined ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) as any }));
    return { s, ev, call, thread };
  }

  test("a form returns its answers as data; a bad answer is refused", async () => {
    const { s, ev, call, thread } = rich();
    const pending = call("/ask/form?wait=20", { title: "New service", fields: [{ name: "name", label: "Name", required: true }, { name: "db", type: "choice", options: ["postgres", "sqlite"] }] });
    await Bun.sleep(150);
    expect(ev.asks[0]).toMatchObject({ kind: "form", title: "New service", fields: [{ name: "name" }, { name: "db", options: ["postgres", "sqlite"] }] });
    expect(() => bridge.answer(thread, ev.asks[0].id, JSON.stringify({ db: "sqlite" }))).toThrow(/required/);
    bridge.answer(thread, ev.asks[0].id, JSON.stringify({ name: "api", db: "sqlite" }));
    const r = (await pending).body;
    expect(r).toMatchObject({ status: "answered", answer: { name: "api", db: "sqlite" } });
    expect(r.summary).toContain('name: "api"');
    expect((await call("/ask/form", { title: "x", fields: [{ name: "bad name" }] })).status).toBe(400);
    s.close();
  });

  test("a plan left waiting stays open when the reply ends (its answer then starts the next message); a secret is cancelled", async () => {
    const { s, ev, call } = rich();
    const r = (await call("/plan?wait=0", { title: "Refactor", markdown: "1. One\n2. Two" })).body;
    expect(r.status).toBe("waiting"); expect(r.hint).toContain("next message");
    expect(ev.asks[0]).toMatchObject({ kind: "plan", markdown: "1. One\n2. Two" });
    const sec = (await call("/secret?wait=0", { name: "API_KEY", why: "tests" })).body;
    expect(sec.status).toBe("waiting");
    expect((await call("/secret?wait=0", { name: "API_KEY", why: "x", file: "../.env" })).status).toBe(400);
    expect((await call("/secret?wait=0", { name: "API_KEY", why: "x", file: "config.json" })).status).toBe(400);
    s.close();
    expect(ev.settled).toContainEqual([r.id, "open"]);
    expect(ev.settled.find((x) => x[0] === sec.id)?.[1]).toBe("cancelled");
  });

  test("a secret reaches only the file: the agent learns it was saved and whether git ignores it", async () => {
    const { s, ev, call, thread } = rich();
    const pending = call("/secret?wait=20", { name: "API_KEY", why: "To call the API" });
    await Bun.sleep(150);
    expect(ev.asks[0]).toMatchObject({ kind: "secret", secret: { name: "API_KEY", file: ".env" } });
    expect(() => bridge.answer(thread, ev.asks[0].id, "sk-test")).toThrow(/own card/); // never through a plain answer
    const req = bridge.secretEntered(thread, ev.asks[0].id);
    req.done(false);
    const r = (await pending).body;
    expect(r).toMatchObject({ status: "answered", answer: { saved: true, name: "API_KEY", file: ".env", gitignored: false } });
    expect(JSON.stringify(ev.settled)).not.toContain("sk-test");
    s.close();
  });

  test("checkpoint, then review only what changed since it; restoring asks the person first", async () => {
    const { s, ev, call, thread } = rich();
    writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
    const cp = (await call("/checkpoint", { name: "before b" })).body;
    expect(cp).toMatchObject({ name: "before b", files: 1 });
    writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
    const rv = call("/review?wait=20", { title: "Add b", since: cp.id });
    await Bun.sleep(400);
    const card = ev.asks.at(-1);
    expect(card).toMatchObject({ kind: "review", files: ["b.ts"] });
    expect(card.diff).toContain("+export const b = 1;");
    expect(card.diff).not.toContain("a = 2"); // a.ts changed before the checkpoint
    bridge.answer(thread, card.id, JSON.stringify({ decision: "changes", comments: [{ file: "b.ts", line: 1, side: "after", text: "rename" }] }));
    const r = (await rv).body;
    expect(r.answer).toEqual({ decision: "changes", comments: [{ file: "b.ts", line: 1, side: "after", text: "rename" }] });
    expect(r.summary).toContain("b.ts line 1");
    const restore = call(`/checkpoint/${cp.id}/restore`, {});
    await Bun.sleep(150);
    const ask = ev.asks.at(-1);
    expect(ask.question).toContain('"before b"');
    bridge.answer(thread, ask.id, "Allow");
    expect((await restore).body).toMatchObject({ removed: ["b.ts"] });
    expect(existsSync(join(repo, "b.ts"))).toBe(false);
    expect(readFileSync(join(repo, "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect((await call("/review?wait=0", { title: "none", since: cp.id })).status).toBe(400); // nothing changed since
    s.close();
  });

  test("a background process and a wait on it; a resume wait continues the conversation after the reply ends", async () => {
    const { s, ev, call } = rich();
    const cmd = process.platform === "win32" ? "Start-Sleep -Milliseconds 300; Write-Output ready; Start-Sleep -Seconds 30" : "sleep 0.3; echo ready; sleep 30";
    const p = (await call("/process", { command: cmd, name: "srv" })).body;
    expect(p).toMatchObject({ name: "srv", state: "running" });
    const w = (await call("/triggers/wait?wait=20", { process: p.id, output: "^ready$" })).body;
    expect(w).toMatchObject({ status: "happened" });
    expect((await call(`/process/${p.id}?tail=5`)).body.output).toContain("ready");
    expect((await call(`/process/${p.id}/stop`, {})).body.state).toBe("stopped");
    expect((await call("/triggers/wait", { port: 1, url: "https://x" })).status).toBe(400); // exactly one thing
    const later = (await call("/triggers/wait?wait=0", { minutes: 0.1, resume: true })).body;
    expect(later.status).toBe("waiting");
    s.close(); // the reply ends; the wait goes on
    await Bun.sleep(6500);
    expect(ev.resumed).toHaveLength(1);
    expect(ev.resumed[0]).toMatchObject({ via: "event" });
    expect(ev.resumed[0].prompt).toContain("happened");
    expect(ev.waits.at(-1)).toMatchObject({ id: later.id, state: "happened" });
  }, 20000);

  test("usage tells the agent its own numbers and advises when the context is large", async () => {
    const { s, call } = rich();
    const r = (await call("/usage")).body;
    expect(r).toMatchObject({ agent: "claude-code", context: 160_000, replies: 3, contextWarnAt: 150_000 });
    expect(r.advice).toContain("compact");
    s.close();
  });
});
