import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { changesIn, commitPrompt, commitSystem, completePrompt, completeSystem, fit, fitDiff, inserted, messageOf, untrailed, type AssistAgent, type Assisted, type Choice, type CommitAsk, type CompleteAsk, type Piece } from "../shared/assist.ts";
import type { AgentModelCatalog } from "../shared/agentusage.ts";
import { DAEMON_VERSION } from "../shared/version.ts";
import { agentEnv } from "./agentenv.ts";
import { getAgentModels } from "./agentmodels.ts";
import { CONNECTORS } from "./agents.ts";
import { knownUsage } from "./agentusage.ts";
import { exec, repo, runGit } from "./git.ts";
import { configDir } from "./paths.ts";
import { ask as askOnce, behind, binaryOf, CODEX_OFF, lockedArgs } from "./personaengine.ts";
import { agentPolicy, DIFF_EXCLUDES, isInside, isSecretName } from "./policy.ts";
import * as ws from "./workspaces.ts";
import { diffTrees, headTree, treeNow } from "./worktree.ts";

/**
 * Suggestions for a code editor and commit messages (shared/assist.ts). Whoever writes them gets one text and has no tool, no session that is kept,
 * and none of the person's servers, hooks or instructions. To answer in about a second a helper waits ready: for Claude Code a process that takes one
 * question and ends, for Codex a program that opens a new empty conversation for each. They end after some minutes without a question.
 */
type Heard = { text: string; first?: number; model?: string; usage: Assisted["usage"] };
type Ask = { /** Not for the person's editor: one of Doroko's own questions. */ own?: boolean; system: string; prompt: string; model?: string; effort?: string; signal: AbortSignal };
const IDLE_MS = 4 * 60_000, MOST_MS = 90_000, MOST_AT_ONCE = 4;
const home = () => { const d = join(configDir(), "assist"); mkdirSync(d, { recursive: true, mode: 0o700 }); return d; };
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
function lines(stream: ReadableStream<Uint8Array>, each: (m: any) => void, end: () => void) {
  void (async () => {
    let rest = ""; const d = new TextDecoder();
    try { for await (const c of stream) { const all = (rest + d.decode(c, { stream: true })).split("\n"); rest = all.pop()!; for (const l of all) { let m: any; try { m = JSON.parse(l); } catch { continue; } each(m); } } } catch { /* it ended */ }
    end();
  })();
}

// ---------- Claude Code: one process for one question, started before it is asked ----------
type Spare = { key: string; proc: Bun.Subprocess<"pipe", "pipe", "ignore">; on?: (m: any) => void; gone?: () => void; dead?: boolean };
let spare: Spare | undefined;
function claude(system: string, model?: string, effort?: string): Spare {
  const bin = binaryOf("claude-code"); if (!bin) throw new Error("Claude Code is not installed on this device");
  const args = lockedArgs({ agent: "claude-code", ...(model ? { model } : {}) }, system, false).args;
  args[args.indexOf("--effort") + 1] = effort ?? "low";
  const cwd = home(), s: Spare = { key: JSON.stringify([system, model, effort]), proc: Bun.spawn([bin, ...args, "--input-format", "stream-json", "--include-partial-messages"],
    { cwd, env: agentEnv(effort ? {} : { MAX_THINKING_TOKENS: "0" }, cwd), stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true }) };
  lines(s.proc.stdout, (m) => s.on?.(m), () => { s.dead = true; if (spare === s) spare = undefined; s.gone?.(); });
  return s;
}
function askClaude(a: Ask, again: boolean): Promise<Heard> {
  const key = JSON.stringify([a.system, a.model, a.effort]), s = spare && !spare.dead && spare.key === key ? spare : claude(a.system, a.model, a.effort);
  if (again && spare && spare !== s) spare.proc.kill(); // it waits for a question nobody asks any more
  if (again || spare === s) spare = undefined;
  const t0 = performance.now(), got: Heard = { text: "", usage: { input: 0, output: 0, cached: 0 } };
  return new Promise<Heard>((done, fail) => {
    let over = false;
    const end = (e?: Error) => { if (over) return; over = true; a.signal.removeEventListener("abort", stop); s.proc.kill(); count("claude-code", got, a.own); if (e) fail(e); else done(got); if (again) setTimeout(() => { try { if (!spare && !resting) spare = claude(a.system, a.model, a.effort); } catch { /* the next question says why */ } }, 50); };
    const stop = () => end(new Error("stopped"));
    a.signal.addEventListener("abort", stop, { once: true });
    s.gone = () => end(new Error("Claude Code ended without an answer"));
    s.on = (m) => {
      if (m.type === "system" && m.subtype === "init" && typeof m.model === "string") got.model = m.model.slice(0, 80);
      if (m.type === "stream_event") {
        const e = m.event, u = e?.message?.usage ?? e?.usage;
        if (e?.type === "message_start" && u) Object.assign(got.usage, { input: num(u.input_tokens) + num(u.cache_creation_input_tokens), cached: num(u.cache_read_input_tokens) });
        if (e?.type === "message_delta" && u) got.usage.output = num(u.output_tokens);
        if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") { got.first ??= Math.round(performance.now() - t0); got.text += e.delta.text; }
        if (e?.type === "content_block_start" && e.content_block?.type === "tool_use") end(new Error("it tried to use a tool it was not given"));
      }
      if (m.type === "result") {
        if (num(m.total_cost_usd)) got.usage.cost = m.total_cost_usd;
        if (m.is_error) return end(new Error(String(m.result ?? "the model was not reached").slice(0, 200)));
        end();
      }
    };
    if (a.signal.aborted) return stop();
    try { s.proc.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: a.prompt }] } }) + "\n"); void s.proc.stdin.end(); } catch { end(new Error("Claude Code could not be asked")); }
  });
}

// ---------- Codex: one program, a new conversation for each question ----------
type Codex = { proc: Bun.Subprocess<"pipe", "pipe", "ignore">; call: (method: string, params: unknown) => Promise<any>; threads: Map<string, (method: string, p: any) => void>; off: Record<string, { enabled: false }>; next?: { key: string; id: Promise<string> }; dead?: boolean };
let codex: Promise<Codex> | undefined;
async function startCodex(): Promise<Codex> {
  const bin = binaryOf("codex"); if (!bin) throw new Error("Codex is not installed on this device");
  const cwd = home(), proc = Bun.spawn([bin, "app-server", "--listen", "stdio://", ...CODEX_OFF.flatMap((f) => ["--disable", f]), "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0", "-c", 'approval_policy="never"'],
    { cwd, env: agentEnv({}, cwd), stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true });
  let n = 0; const waiting = new Map<number, { done: (v: any) => void; fail: (e: Error) => void }>();
  const say = (m: unknown) => { proc.stdin.write(JSON.stringify(m) + "\n"); void proc.stdin.flush(); };
  const c: Codex = { proc, threads: new Map(), off: {}, call: (method, params) => new Promise((done, fail) => { if (c.dead) return fail(new Error("Codex ended")); const id = ++n; waiting.set(id, { done, fail }); try { say({ id, method, params }); } catch { waiting.delete(id); fail(new Error("Codex ended")); } }) };
  lines(proc.stdout, (m) => {
    if (m.id !== undefined && m.method) { try { say({ id: m.id, error: { code: -32000, message: "not allowed here" } }); } catch { /* ended */ } return; } // it asks for leave to do something
    if (m.id !== undefined) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w?.fail(new Error(String(m.error.message ?? "Codex refused").slice(0, 200))); else w?.done(m.result); return; }
    c.threads.get(m.params?.threadId)?.(m.method, m.params);
  }, () => { c.dead = true; codex = undefined; for (const w of waiting.values()) w.fail(new Error("Codex ended")); for (const t of c.threads.values()) t("ended", {}); });
  const slow = setTimeout(() => proc.kill(), 20_000);
  try {
    await c.call("initialize", { clientInfo: { name: "doroko", version: DAEMON_VERSION }, capabilities: { experimentalApi: true } });
    say({ method: "initialized", params: {} });
    // the person's own servers would start with every conversation
    const names = Object.keys((await c.call("config/read", { includeLayers: false }))?.config?.mcp_servers ?? {});
    c.off = Object.fromEntries(names.map((x) => [x, { enabled: false as const }]));
  } catch (e) { proc.kill(); throw e; } finally { clearTimeout(slow); }
  return c;
}
const threadKey = (a: Pick<Ask, "system" | "model">) => JSON.stringify([a.system, a.model]);
const openThread = async (c: Codex, a: Pick<Ask, "system" | "model">): Promise<string> => (await c.call("thread/start", { ...(a.model ? { model: a.model } : {}), cwd: home(), ephemeral: true, approvalPolicy: "never", sandbox: "read-only", baseInstructions: a.system, developerInstructions: "", environments: [], config: { mcp_servers: c.off } })).thread.id;
async function askCodex(a: Ask, again: boolean): Promise<Heard> {
  const t0 = performance.now(), mine = codex ??= startCodex().catch((e) => { codex = undefined; throw e; }), c = await mine, key = threadKey(a);
  const ready = c.next?.key === key ? c.next.id : openThread(c, a); if (again || c.next?.key === key) c.next = undefined;
  const id = await ready.catch(() => openThread(c, a)), got: Heard = { text: "", usage: { input: 0, output: 0, cached: 0 }, ...(a.model ? { model: a.model } : {}) };
  let turn = "";
  try {
    return await new Promise<Heard>((done, fail) => {
      const stop = () => { if (turn) void c.call("turn/interrupt", { threadId: id, turnId: turn }).catch(() => {}); fail(new Error("stopped")); };
      if (a.signal.aborted) return stop();
      a.signal.addEventListener("abort", stop, { once: true });
      let why = "";
      c.threads.set(id, (method, p) => {
        if (method === "ended") fail(new Error("Codex ended"));
        if (method === "item/agentMessage/delta") { got.first ??= Math.round(performance.now() - t0); got.text += String(p.delta ?? ""); }
        if (method === "item/started" && !["userMessage", "agentMessage", "reasoning", "plan"].includes(p.item?.type)) { stop(); fail(new Error("it tried to use a tool it was not given")); }
        if (method === "thread/tokenUsage/updated") { const u = p.tokenUsage?.last; got.usage = { input: Math.max(0, num(u?.inputTokens) - num(u?.cachedInputTokens)), cached: num(u?.cachedInputTokens), output: num(u?.outputTokens) }; }
        if (method === "error" && !p.willRetry) why = String(p.error?.message ?? "");
        if (method === "turn/completed") { if (p.turn?.status === "completed") done(got); else fail(new Error((why || String(p.turn?.error?.message ?? "Codex did not finish")).slice(0, 200))); }
      });
      c.call("turn/start", { threadId: id, effort: a.effort ?? "low", input: [{ type: "text", text: a.prompt, text_elements: [] }] }).then((r) => { turn = r?.turn?.id ?? ""; if (a.signal.aborted) stop(); }, fail);
    });
  } finally {
    c.threads.delete(id); count("codex", got, a.own);
    void c.call("thread/unsubscribe", { threadId: id }).catch(() => {});
    if (again && !c.dead && !resting && !c.next) { const next = openThread(c, a); next.catch(() => {}); c.next = { key, id: next }; }
  }
}
/** One that was stopped did cost something too, as far as it was said. */
const count = (agent: string, g: Heard, own?: boolean) => { const { cost, ...u } = g.usage; if (u.input || u.output || u.cached) behind.count?.(agent, g.model, { ...u, ...(cost ? { cost } : {}) }, own ? "background" : "editor"); };

// ---------- asking ----------
let idle: ReturnType<typeof setTimeout> | undefined, resting = false;
/** Ends what waits ready. */
export function rest() {
  resting = true; clearTimeout(idle);
  spare?.proc.kill(); spare = undefined;
  const c = codex; codex = undefined; void c?.then((x) => x.proc.kill(), () => {});
}
const open = new Map<string, AbortController>();
export const cancel = (id: string) => { open.get(id)?.abort(); return {}; };
const plan = (agent: string) => { const w = knownUsage(agent)?.windows.map((x) => x.usedPercent).filter(Number.isFinite); return w?.length ? Math.round(Math.max(...w)) : undefined; };
async function run(id: string, c: Choice, system: string, prompt: string, ready: boolean, own?: boolean): Promise<Omit<Assisted, "text" | "pieces" | "left">> {
  if (!agentPolicy().enabled) throw new Error("agents are off on this device (turn them on there: doroko agents on)");
  if (open.has(id)) throw new Error("already asked");
  if (open.size >= MOST_AT_ONCE) throw new Error("device busy");
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), MOST_MS), t0 = performance.now();
  open.set(id, stop); resting = false; clearTimeout(idle);
  try {
    const a: Ask = { ...(own ? { own } : {}), system, prompt, signal: stop.signal, ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}) };
    let got: Heard;
    if (c.agent === "claude-code") got = await askClaude(a, ready);
    else if (c.agent === "codex") got = await askCodex(a, ready);
    else { // started for this one question
      const r = await askOnce({ agent: c.agent, ...(c.model ? { model: c.model } : {}) }, system, prompt, false, stop.signal, own ? undefined : "editor");
      got = { text: r.text, usage: r.spent ?? { input: 0, output: 0, cached: 0 }, ...(r.model ? { model: r.model } : {}) };
      if (stop.signal.aborted) throw new Error("stopped");
    }
    const used = plan(c.agent);
    return { system, prompt, raw: got.text.slice(0, 20_000), agent: c.agent, ms: Math.round(performance.now() - t0), usage: got.usage, ...(got.model ? { model: got.model } : {}), ...(got.first === undefined ? {} : { first: got.first }), ...(used === undefined ? {} : { plan: used }) };
  } finally { clearTimeout(timer); open.delete(id); if (!open.size) { clearTimeout(idle); idle = setTimeout(rest, IDLE_MS); idle.unref?.(); } }
}

/** The folder, if it is one the person gave to Doroko or lies in one. */
function folder(raw: string): string {
  let r = ""; try { if (isAbsolute(raw)) r = realpathSync(raw); } catch { /* not there */ }
  if (!r || !ws.load().some((w) => { try { return isInside(realpathSync(w.path), r); } catch { return false; } })) throw new Error("this folder is not in Doroko yet: add it in the side bar first");
  return r;
}
const secret = (path: string) => path.split("/").some((p) => isSecretName(p));
const ignored = new Map<string, { at: number; yes: boolean }>();
/** Which of these Git ignores. What is asked again within a minute is remembered: a suggestion should not wait for Git. */
async function ignoredOf(root: string, paths: string[]): Promise<Set<string>> {
  const now = Date.now(), key = (p: string) => root + "\n" + p, ask = [...new Set(paths)].filter((p) => now - (ignored.get(key(p))?.at ?? 0) > 60_000);
  if (ask.length) {
    const r = await exec(root, ["check-ignore", "--", ...ask], { allowFail: true, timeout: 5000 }); // 128: not a repository, so nothing is ignored
    const yes = new Set(r.code === 0 ? r.text.split(/\r?\n/) : []);
    if (ignored.size > 2000) ignored.clear();
    for (const p of ask) ignored.set(key(p), { at: now, yes: yes.has(p) });
  }
  return new Set(paths.filter((p) => ignored.get(key(p))?.yes));
}
const sized = (p: Piece) => ({ what: p.what, ...(p.path ? { path: p.path } : {}), chars: p.text.length });

export async function complete(o: CompleteAsk): Promise<Assisted> {
  const root = folder(o.root);
  if (secret(o.path)) throw new Error("files that may hold secrets are never sent");
  const skip = await ignoredOf(root, [o.path, ...o.more.flatMap((p) => p.path ? [p.path] : [])]);
  if (skip.has(o.path)) throw new Error("Git ignores this file, so it is not sent");
  const left: string[] = [], more = o.more.filter((p) => { const why = !p.path ? "" : secret(p.path) ? "may hold secrets" : skip.has(p.path) ? "ignored by Git" : ""; if (why) left.push(`${p.path}: ${why}`); return !why; });
  const r = await run(o.id, o, completeSystem(o), completePrompt(o, more), true);
  const changes = o.edits || o.only ? changesIn(r.raw) : [];
  return { ...r, text: o.only ? "" : fit(inserted(r.raw), o.before, o.after, o.lines), ...(changes.length ? { changes } : {}), left, pieces: [{ what: "This file", path: o.path, chars: o.before.length + o.after.length }, ...more.map(sized)] };
}

const CHANGES = 60_000, EARLIER = 12_000;
export async function commit(o: CommitAsk): Promise<Assisted> {
  const root = folder(o.root); await repo(root);
  const spec = ["--", ".", ...DIFF_EXCLUDES], plain = ["--no-ext-diff", "--no-textconv", "--no-color", "-U3", "--find-renames"];
  const staged = await exec(root, ["diff", "--cached", ...plain, ...spec], { timeout: 20_000 }), left: string[] = [];
  const names = (t: string) => t.split("\0").filter(Boolean), touched = names(await runGit(root, ["diff", "--cached", "--name-only", "-z"]));
  let diff = staged.text, cut = staged.truncated, what = "The changes to commit (staged)";
  if (!touched.length) { // then the editor commits everything
    const d = await diffTrees(root, await headTree(root), await treeNow(root)); diff = d.diff; cut = d.truncated; what = "The changes to commit (nothing is staged, so all of them)";
  } else for (const f of touched) if (secret(f)) left.push(`${f}: may hold secrets`);
  if (!diff.trim()) throw new Error(left.length ? "the only changes are in files that may hold secrets, which are never sent" : "there is nothing to commit");
  const fits = fitDiff(diff, CHANGES); for (const f of fits.cut) left.push(`${f}: only the beginning, it is long`);
  if (cut) left.push("the changes are very large, so only a part was read");
  const more: Piece[] = [];
  const log = o.history ? (await exec(root, ["log", `-${o.history}`, "--no-merges", "--format=%B%x00"], { allowFail: true, timeout: 10_000 })).text.split("\0").map((m) => untrailed(m)).filter(Boolean) : []; // messages only: no names, no addresses
  if (log.length) more.push({ what: "Earlier messages, newest first", text: log.map((m) => m.length > 600 ? m.slice(0, 600) + " […]" : m).join("\n---\n").slice(0, EARLIER) });
  if (log.length) {
    const last = (await exec(root, ["log", "-3", "--no-merges", "--format=%x00%s%n", "--stat=100", "-p", ...plain, ...spec], { allowFail: true, timeout: 15_000, maxOut: 400_000 })).text.split("\0").filter((x) => x.trim());
    if (last.length) more.push({ what: "What the last commits changed (their beginnings)", text: last.map((c) => c.length > EARLIER / 3 ? c.slice(0, EARLIER / 3) + "\n[…]" : c).join("\n") });
  }
  const branch = (await runGit(root, ["branch", "--show-current"], { allowFail: true })).trim(); if (branch) more.push({ what: "Branch", text: branch });
  if (o.draft.trim()) more.push({ what: "What the person wrote so far", text: o.draft });
  more.push({ what, text: fits.text });
  const r = await run(o.id, o, commitSystem(o.rules), commitPrompt(more), false), text = messageOf(r.raw);
  if (!text) throw new Error("the model did not write a message: try again, or choose another model");
  return { ...r, text, left, pieces: more.map(sized) };
}

// ---------- who can write them ----------
const lists = new Map<string, { at: number; list: Promise<AgentModelCatalog> }>();
export function models(agent: string): Promise<AgentModelCatalog> {
  const had = lists.get(agent);
  if (had && Date.now() - had.at < 15 * 60_000) return had.list;
  const list = getAgentModels(agent); lists.set(agent, { at: Date.now(), list });
  void list.then((l) => { if (!l.models.length) lists.delete(agent); }, () => lists.delete(agent));
  return list;
}
/** The small, quick one of each. */
const QUICK: Record<string, string> = { codex: "gpt-6-luna", "claude-code": "haiku" };
const place = (id: string) => { const i = Object.keys(QUICK).indexOf(id); return i < 0 ? 9 : i; };
export const agents = (): AssistAgent[] => CONNECTORS.filter((c) => binaryOf(c.id)).map((c) => { const used = plan(c.id); return { id: c.id, name: c.name, ready: !!QUICK[c.id], ...(QUICK[c.id] ? { quick: QUICK[c.id] } : {}), ...(used === undefined ? {} : { plan: used }) }; })
  .sort((a, b) => place(a.id) - place(b.id)); // the quickest first
/** One question of Doroko's own to a quick model without tools, as for a suggestion. */
export async function once(system: string, prompt: string): Promise<string> {
  const a = agents().find((x) => x.quick); if (!a) throw new Error("neither Codex nor Claude Code is installed on this device");
  return (await run("own-" + crypto.randomUUID(), { agent: a.id, model: a.quick! }, system, prompt, false, true)).raw;
}
