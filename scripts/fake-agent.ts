// A stand-in for the `claude` CLI used by the end-to-end tests: same stream-json shape as the real one, deterministic, no network.
// Prompts steer it: "SLOW" waits (so a test can stop it), "FAIL" ends with an error result.
const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const resume = flag("--resume");
const streamIn = flag("--input-format") === "stream-json";
const raw = await Bun.stdin.text();
let prompt = raw, images = 0;
if (streamIn) {
  try {
    const m = JSON.parse(raw.trim().split("\n")[0]!);
    const parts = Array.isArray(m.message?.content) ? m.message.content : [];
    images = parts.filter((p: any) => p.type === "image").length;
    prompt = parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
  } catch { /* leave as is */ }
}
const sid = resume ?? "fa4e0000-0000-4000-8000-000000000001";
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const systemPrompt = flag("--append-system-prompt") ?? "";

// A suggestion or a commit message (daemon/assist.ts): no tools, one answer in marks.
const own = flag("--system-prompt") ?? "", mark = /<(insert|message)>/.exec(own)?.[1];
if (mark) {
  out({ type: "system", subtype: "init", session_id: sid, model: flag("--model") ?? "fake" });
  out({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: prompt.length >> 2 } } } });
  if (prompt.includes("SLOW")) await sleep(30_000);
  if (prompt.includes("LIMIT")) { out({ type: "result", is_error: true, result: "You've hit your 5-hour limit" }); process.exit(1); }
  if (/const again/.test(prompt)) await sleep(900);
  const change = (o: string, n: string) => `<edit>\n<old>\n${o}\n</old>\n<new>\n${n}\n</new>\n</edit>`;
  const said = prompt.includes("## Now\n") ? `</insert>${change("  return width * height;", "  return wide * height;")}${change("console.log(area(3, 4));", "const size = area(3, 4);\nif (size > 0) console.log(size);")}<insert>` : mark === "insert" ? "2 * (width + height);" : `feat: ${/^\+\+\+ b\/(.*)$/m.exec(prompt.slice(prompt.indexOf("## The changes")))?.[1]}\n\nCo-Authored-By: Fake <a@b.c>`;
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `Here: <${mark}>${said}</${mark}>` } } });
  out({ type: "result", result: "", total_cost_usd: 0.001, usage: { input_tokens: prompt.length >> 2, output_tokens: 9 } });
  process.exit();
}
out({ type: "system", subtype: "init", session_id: sid });
out({ type: "stream_event", event: { type: "message_start", message: { id: "msg_a" } } });
out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
for (const w of ["Looking ", "at the ", "files. "]) { out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: w } } }); await sleep(120); }
out({ type: "assistant", message: { id: "msg_a", content: [{ type: "text", text: "Looking at the files. " }, { type: "tool_use", id: "toolu_fake1", name: "Glob", input: { pattern: "*.txt" } }] } });
await sleep(150);
out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_fake1", content: [{ type: "text", text: "a.txt" }] }] } });
if (prompt.includes("SLOW")) await sleep(30_000);
if (!resume && prompt.includes("LIMIT_RESET")) {
  out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 2 } });
  out({ type: "result", is_error: true, result: "You've hit your 5-hour limit" });
  process.exit(1);
}
// "BRIDGE": use the Doroko bridge like a real agent would (notify, progress, a question it waits on, a tool the person defined).
let bridgeNote = "";
// The bridge advertises its capabilities in MCP initialization. The system prompt
// only carries the general chat instructions.
async function doroko(method: string, params: object) {
  const config = await Bun.file(flag("--mcp-config")!).json();
  const server = config.mcpServers.doroko;
  const response = await fetch(server.url, {
    method: "POST", headers: { ...server.headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await response.json()).result;
}
if (images && prompt.includes("code.struct")) {
  const call = (args: object) => doroko("tools/call", { name: "doroko", arguments: args });
  const docs = await call({ path: "code" });
  if (docs.content[0].text.includes("code.struct")) {
    await call({ action: "code.struct", input: {
      title: "ImageView", fields: [{ name: "stride", type: "usize", why: "Bytes between row starts." }],
    } });
  }
}
if (prompt.includes("BRIDGE")) {
  const U = process.env.DOROKO_BRIDGE_URL, T = process.env.DOROKO_BRIDGE_TOKEN, mcp = flag("--mcp-config");
  const h = { authorization: `Bearer ${T}`, "content-type": "application/json" };
  const post = async (p: string, b: unknown) => (await fetch(U + p, { method: "POST", headers: h, body: JSON.stringify(b) })).json();
  await post("/notify", { title: "Halfway there", body: "the bridge works", level: "success" });
  await post("/progress", { label: "Working", value: 1, max: 2 });
  let r = await post("/ask?wait=20", { question: "Pick a color", options: ["red", "blue"] });
  while (r.status === "waiting") r = await (await fetch(`${U}/ask/${r.id}?wait=20`, { headers: h })).json();
  const tool = await post("/tools/e2e_echo", { msg: "hi" });
  const plan = await post("/calendar", { prompt: "look again", title: "Look again", inMinutes: 30, every: 60 });
  const { existsSync } = await import("node:fs");
  const { instructions } = await doroko("initialize", { protocolVersion: "2025-06-18" });
  bridgeNote = ` bridge:answer=${r.answer ?? r.status} tool=${String(tool.output ?? tool.error).trim()} calendar=${plan.id ? "ok" : plan.error} mcp=${mcp && existsSync(mcp) ? "yes" : "no"} guide=${instructions.includes("DOROKO_BRIDGE_URL") ? "yes" : "no"}`;
}
// "PEERSHELL <device> <command>": run a command on another device through the bridge (the person approves it, and the reply says what came back).
const peer = /PEERSHELL (\S+) (.+)/.exec(prompt);
if (peer) {
  const U = process.env.DOROKO_BRIDGE_URL, T = process.env.DOROKO_BRIDGE_TOKEN;
  const h = { authorization: `Bearer ${T}`, "content-type": "application/json" };
  for (;;) {
    const res = await fetch(U + "/shell/run", { method: "POST", headers: h, body: JSON.stringify({ device: peer[1], command: peer[2] === "MARKER" ? "echo " + ["peer", "e2e", "leakcheck"].join("-") : peer[2] }) }); // MARKER: a command the prompt never spells out, so a search of the server's data for it can only find what the server was shown
    const text = await res.text();
    if (res.status === 409 && /Waiting for the person/.test(text)) continue; // the person has not answered yet: keep waiting
    bridgeNote += ` peershell:${res.status}:${text.replace(/\s+/g, " ").slice(0, 400)}`;
    break;
  }
}
out({ type: "stream_event", event: { type: "message_start", message: { id: "msg_b" } } });
out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
const rich = ["## How auth works", "", "The login flow lives in `src/auth.ts` and has **three** steps:", "", "1. Check the *password* with argon2id", "2. Create a session", "3. Return a CSRF token", "", "```ts", "export async function login(user: string, pw: string) {", "  return createSession(await verify(user, pw));", "}", "```", "", "| file | role |", "|---|---|", "| auth.ts | login |", "| db.ts | storage |", "", "> Sessions expire after 30 days.", "", "Here is the screenshot: ![the pixel](doroko-image:pixel.png)"].join(String.fromCharCode(10));
// A task with shared context, or a handover, points at a transcript file: say what was said and whether the file could be read.
const brief = /^\[(?:The person shared|You are taking over)[^\n]*\]/.exec(prompt)?.[0] ?? "";
const transcriptFile = /(?:is in|, is in) (.+?\.md): read it/.exec(brief)?.[1];
if (transcriptFile) bridgeNote += ` context:${(await Bun.file(transcriptFile).text().catch(() => "unreadable")).includes("Pick a color") ? "has-question" : "missing"}`;
const reply = prompt.includes("RICH") ? rich : `resumed:${resume ?? "no"} images:${images} preamble:${systemPrompt.includes("doroko-image:") ? "yes" : "no"} prompt:${prompt.split("\n")[0]}${bridgeNote}\n\n![the pixel](doroko-image:pixel.png)`;
out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } } });
out({ type: "assistant", message: { id: "msg_b", content: [{ type: "text", text: reply }] } });
if (prompt.includes("FAIL")) { out({ type: "result", is_error: true, result: "simulated failure" }); process.exit(1); }
out({ type: "result", subtype: "success", is_error: false, result: reply, total_cost_usd: 0.0123, usage: { input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 340 } });
