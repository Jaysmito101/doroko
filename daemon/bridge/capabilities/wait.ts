import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { connect } from "node:net";
import { toolUrl } from "../../../shared/bridge.ts";
import { relPath } from "../../../shared/rpc.ts";
import { resolveWriteTarget } from "../../policy.ts";
import * as procs from "../../procs.ts";
import { ApiError, bad, spend, type Capability, type Session, type WaitBlock } from "../types.ts";

/**
 * Waiting for something without spending tokens on polling: a background process to end (or print a line), a local port to open, a URL to
 * answer, a file to change, or just time to pass. The agent can wait in the call (up to ~100 s at a time), or, with "resume", end its reply:
 * when it happens (or times out) the conversation continues with a message saying so.
 */
type W = {
  id: string; session: Session; owner: string; what: string; resume: boolean; at: number; until: number;
  state: WaitBlock["state"]; detail?: string; seen: boolean; sessionOpen: boolean;
  waiters: Set<() => void>; stop: () => void;
};
const waits = new Map<string, W>();
const MAX_ACTIVE = 5, MAX_WAIT_S = 100, DEFAULT_WAIT_S = 90;
const owner = (s: Session) => (s.mode === "chat" && s.thread ? `chat:${s.thread}` : `session:${s.id}`); // the same as process.ts
const block = (w: W): WaitBlock => ({ k: "wait", id: w.id, what: w.what, state: w.state, resume: w.resume, at: w.at, until: w.until, ...(w.detail ? { detail: w.detail } : {}) });
const mins = (ms: number) => { const m = Math.round(ms / 60_000); return m < 1 ? "under a minute" : m < 120 ? `${m} min` : `${Math.round(m / 60)} h`; };

function finish(w: W, state: "happened" | "timeout" | "cancelled", detail?: string) {
  if (w.state !== "waiting") return;
  w.state = state; if (detail) w.detail = detail.slice(0, 500);
  w.stop();
  try { w.session.hooks.wait?.(block(w)); } catch {}
  for (const f of w.waiters) f();
  w.waiters.clear();
  if (!w.sessionOpen) deliver(w);
}

/** After the reply that asked has ended: a "resume" wait continues the conversation with a message. */
function deliver(w: W) {
  waits.delete(w.id);
  if (!w.resume || w.seen || w.state === "cancelled" || w.state === "waiting") return;
  const took = mins(Date.now() - w.at);
  const msg = w.state === "happened"
    ? `[Doroko: what you were waiting for happened after ${took}: ${w.what}.${w.detail ? ` ${w.detail}` : ""} Continue the task from where you left off.]`
    : `[Doroko: what you were waiting for did not happen within ${took}: ${w.what}. Check why (process.logs may help), then continue or tell the person.]`;
  try { w.session.hooks.resume?.(msg, "event"); } catch (e) { w.session.logger?.warn(`bridge: could not continue the conversation after a wait: ${(e as Error).message}`); }
}

function portOpen(port: number): Promise<boolean> {
  const one = (host: string) => new Promise<boolean>((resolve) => {
    const c = connect({ host, port });
    const done = (ok: boolean) => { c.destroy(); resolve(ok); };
    c.setTimeout(1500, () => done(false));
    c.once("connect", () => done(true));
    c.once("error", () => done(false));
  });
  return one("127.0.0.1").then((ok) => ok || one("::1"));
}
async function urlAnswers(url: string): Promise<number | null> {
  try { const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(4000) }); await r.body?.cancel(); return r.status < 500 ? r.status : null; } catch { return null; }
}
const sig = (f: string) => { try { const st = statSync(f); return `${st.mtimeMs}:${st.size}`; } catch { return "missing"; } };

/** Polls `check` until it answers something (what happened) or the wait ends. */
function poll(w: W, everyMs: number, check: () => Promise<string | null> | string | null) {
  let busy = false;
  const t = setInterval(async () => {
    if (busy || w.state !== "waiting") return;
    busy = true;
    try { const r = await check(); if (r !== null) finish(w, "happened", r); } catch { /* try again next time */ }
    busy = false;
  }, everyMs);
  return () => clearInterval(t);
}

async function waitIn(w: W, seconds: number) {
  if (w.state === "waiting" && seconds > 0) {
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); w.waiters.delete(done); resolve(); };
      const t = setTimeout(done, seconds * 1000);
      w.waiters.add(done);
    });
  }
  if (w.state !== "waiting") w.seen = true;
  return {
    id: w.id, status: w.state, what: w.what, ...(w.detail ? { detail: w.detail } : {}),
    ...(w.state === "waiting" ? { hint: w.resume ? "Still waiting. Call triggers.check to keep waiting, or end your reply: the conversation continues by itself when it happens." : "Still waiting: call triggers.check (GET /triggers/wait/{id}) to keep waiting." } : {}),
  };
}

const ID = { name: "id", type: "id", required: true, in: "path", desc: "The wait's id." } as const;
const WAIT = { name: "wait", type: "integer", min: 0, maxValue: MAX_WAIT_S, in: "query", desc: `Seconds to wait in this call (default ${DEFAULT_WAIT_S}).` } as const;
const mine = (s: Session, id: string) => { const w = waits.get(id); if (!w || w.owner !== owner(s)) throw new ApiError(404, "no wait with that id in this conversation"); return w; };

/** Is this one of this conversation's waits? */
export const isWait = (s: Session, id: string) => waits.get(id)?.owner === owner(s);

export const wait: Capability = {
  id: "wait", base: "/wait", section: "Triggers", title: "Wait for something",
  summary: "Wait for a process to end or print a line, a port to open, a URL to answer, a file to change, or a delay, without polling; optionally end your reply and continue when it happens.",
  use: [
    "A server you started should come up (wait for its port or a \"ready\" line) before you test it.",
    "A long build, test run or deploy (a background process, or a CI watcher like `gh run watch` started with process.start) must finish first.",
    "Waiting longer than a few minutes: set resume and end your reply instead of sleeping or polling.",
  ],
  avoid: ["sleep loops and repeated checks in your shell: they cost tokens and block the reply.", "Waiting on the person: use ask."],
  rules: [
    "Give exactly one of: process (an id from process.start; with output, a regular expression a line must match, otherwise it waits for the process to end), port (on this machine), url (https, or http on this machine; any answer below 500 counts), file (in the workspace: changes, appears or disappears), or minutes (a delay).",
    "triggers.wait waits up to ~100 s in the call; triggers.check keeps waiting. timeoutMinutes ends the wait (default 30, at most 1440).",
    "resume: true lets you end your reply while it waits: when it happens or times out, the conversation continues with a message saying so (in chat; a wait you already saw finish sends nothing). Say in your reply what you are waiting for.",
    `At most ${MAX_ACTIVE} waits at once per conversation. Waits do not survive a restart of Doroko on this device.`,
  ],
  related: ["process", "triggers"],
  example: { action: "triggers.wait", input: { port: 5173, timeoutMinutes: 2 } },
  actions: [
    {
      name: "wait", method: "POST", path: "/wait",
      summary: "Start waiting for one thing, and wait up to ~100 s in this call.",
      input: [
        { name: "process", type: "id", desc: "A background process (process.start)." },
        { name: "output", type: "string", max: 200, desc: "With process: a regular expression (case-insensitive) one of its output lines must match." },
        { name: "port", type: "integer", min: 1, maxValue: 65535, desc: "A TCP port on this machine that should accept connections." },
        { name: "url", type: "string", max: 2000, desc: "A URL that should answer (https, or http on this machine)." },
        { name: "file", type: "string", max: 500, desc: "A file in the workspace that should change, appear or disappear." },
        { name: "minutes", type: "number", min: 0.1, maxValue: 1440, desc: "Just wait this long." },
        { name: "timeoutMinutes", type: "number", min: 0.1, maxValue: 1440, desc: "Give up after this long (default 30)." },
        { name: "resume", type: "boolean", desc: "Continue the conversation with a message when it happens, so you can end your reply now (chat only)." },
        WAIT,
      ],
      answer: `{"id", "status": "waiting" | "happened" | "timeout" | "cancelled", "what", "detail"?}`,
      async run(s, i) {
        const given = ["process", "port", "url", "file", "minutes"].filter((k) => i[k] !== undefined);
        if (given.length !== 1) throw bad("give exactly one of process, port, url, file or minutes");
        if (i.output && !i.process) throw bad("output goes with process");
        if (i.resume && (s.mode !== "chat" || !s.hooks.resume)) throw bad("resume only works in a chat");
        const active = [...waits.values()].filter((w) => w.owner === owner(s) && w.state === "waiting");
        if (active.length >= MAX_ACTIVE) throw new ApiError(429, `at most ${MAX_ACTIVE} waits at once: cancel one (triggers.cancel) or let one finish`);
        spend(s, "waits", 20, "waits");
        const now = Date.now(), timeout = (i.minutes ?? i.timeoutMinutes ?? 30) * 60_000;
        const w: W = { id: randomBytes(8).toString("hex"), session: s, owner: owner(s), what: "", resume: i.resume === true, at: now, until: now + timeout, state: "waiting", seen: false, sessionOpen: true, waiters: new Set(), stop: () => {} };
        const stops: (() => void)[] = [];
        if (i.process) {
          let p: ReturnType<typeof procs.get>;
          try { p = procs.get(owner(s), i.process); } catch { throw bad("no background process with that id in this conversation (process.list)"); }
          let re: RegExp | undefined;
          if (i.output) { try { re = new RegExp(i.output, "i"); } catch { throw bad("output is not a valid regular expression"); } }
          w.what = re ? `"${p.name}" printing a line matching /${i.output}/` : `"${p.name}" to finish`;
          const ended = () => `It ${p.state === "stopped" ? "was stopped" : `exited with code ${p.code ?? "?"}`}.`;
          if (re) {
            const hit = p.lines.slice(-200).find((l) => re!.test(l.text)); // already printed before the wait started
            if (hit) { w.state = "happened"; w.detail = `It printed: ${hit.text.slice(0, 300)}`; }
            else stops.push(procs.watch(p, (_p, line) => { if (line && re!.test(line.text)) finish(w, "happened", `It printed: ${line.text.slice(0, 300)}`); else if (!line && p.state !== "running") finish(w, "happened", `It ended before printing that. ${ended()}`); }));
          } else if (p.state !== "running") { w.state = "happened"; w.detail = ended(); }
          else stops.push(procs.watch(p, (_p, line) => { if (!line && p.state !== "running") finish(w, "happened", ended()); }));
        } else if (i.port) {
          w.what = `port ${i.port} to accept connections`;
          if (await portOpen(i.port)) { w.state = "happened"; w.detail = "It was already open."; }
          else stops.push(poll(w, 1500, async () => ((await portOpen(i.port)) ? "It is open now." : null)));
        } else if (i.url) {
          const url = toolUrl(i.url);
          if (!url || /\{\{/.test(i.url)) throw bad("url must be https, or http on this machine (localhost, 127.0.0.1)");
          w.what = `${url} to answer`;
          stops.push(poll(w, 4000, async () => { const st = await urlAnswers(url); return st === null ? null : `It answered with status ${st}.`; }));
        } else if (i.file) {
          const rel = relPath(i.file.replace(/\\/g, "/").replace(/^\.\//, ""));
          let full: string;
          try { if (!rel) throw new Error("not a path inside the workspace"); full = resolveWriteTarget(s.cwd, rel); } catch (e) { throw bad(`file: ${(e as Error).message}`); }
          const first = sig(full!);
          w.what = `${rel} to ${first === "missing" ? "appear" : "change"}`;
          stops.push(poll(w, 2000, () => { const now2 = sig(full!); return now2 === first ? null : now2 === "missing" ? "It was deleted." : first === "missing" ? "It appeared." : "It changed."; }));
        } else {
          w.what = `${i.minutes} minute${i.minutes === 1 ? "" : "s"} to pass`;
        }
        const timer = setTimeout(() => (i.minutes ? finish(w, "happened", "The time is up.") : finish(w, "timeout")), timeout);
        w.stop = () => { clearTimeout(timer); for (const f of stops) f(); };
        if (w.state !== "waiting") w.stop();
        waits.set(w.id, w);
        try { s.hooks.wait?.(block(w)); } catch {}
        return waitIn(w, i.wait ?? DEFAULT_WAIT_S);
      },
    },
    {
      name: "check", method: "GET", path: "/wait/{id}",
      summary: "Keep waiting (up to ~100 s per call) for an earlier wait.",
      input: [ID, WAIT],
      answer: "Same as triggers.wait.",
      run(s, i) { return waitIn(mine(s, i.id), i.wait ?? DEFAULT_WAIT_S); },
    },
    {
      name: "cancel", method: "POST", path: "/{id}/cancel",
      summary: "Stop waiting (nothing more is sent about it).",
      input: [ID],
      answer: `{"id", "status": "cancelled"}`,
      run(s, i) { const w = mine(s, i.id); finish(w, "cancelled"); return { id: w.id, status: w.state }; },
    },
  ],
  onClose(s) {
    for (const w of [...waits.values()]) {
      if (w.session !== s) continue;
      w.sessionOpen = false;
      for (const f of w.waiters) f();
      if (w.state !== "waiting") deliver(w); // finished before the reply ended: a resume wait the agent never saw still continues the conversation
      else if (!w.resume) finish(w, "cancelled");
    }
  },
};

/** The person cancelled a wait from its card in the conversation. */
export function cancelFromDashboard(thread: string, id: string) {
  const w = waits.get(id);
  if (!w || w.owner !== `chat:${thread}`) throw new Error("that wait is no longer active");
  finish(w, "cancelled");
  return { ok: true };
}
