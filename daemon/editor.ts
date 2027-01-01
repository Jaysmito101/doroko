import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { BIG_LINE, editorCode, EDITOR_METHODS, editorText, EDITOR_VERSION, parseAuth, SMALL_LINE, type Auth, type EditorView, type Hello } from "../shared/editor.ts";
import { DAEMON_VERSION } from "../shared/version.ts";
import * as activity from "./activity.ts";
import { writeAtomic } from "./atomicfile.ts";
import { appUrl, loadConfig } from "./config.ts";
import { verifySignature, type Identity } from "./identity.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import { editorPolicy } from "./policy.ts";

/**
 * Lets a code editor on this computer use this device's chats (shared/editor.ts). Off unless its owner turns it on here (`doroko vscode`).
 *
 * It is a pipe and not a port, so no web page can reach it. Its name is new each time and written to the private folder, so nobody can sit
 * there first. An editor is let in once its key was approved, here or by one of the account's browsers.
 */
type Trusted = { pk: string; name: string; at: number };
type Saved = { v: 1; trusted: Trusted[]; /** Editors the extension was installed in (daemon/editorinstall.ts). */ installed: string[] };
type State = { pid: number; pipe: string; waiting: EditorView["waiting"]; error?: string };
const savedFile = () => join(configDir(), "editors.json"), stateFile = () => join(configDir(), "editor.json");
const MOST = 20, MOST_OPEN = 16, MOST_WAITING = 3, AUTH_MS = 10_000, WAIT_MS = 10 * 60_000;

export function saved(): Saved {
  try {
    const s = JSON.parse(readFileSync(savedFile(), "utf8")) as Saved;
    return { v: 1, trusted: (Array.isArray(s.trusted) ? s.trusted : []).filter((t) => /^[0-9a-f]{64}$/.test(t?.pk) && typeof t.name === "string" && Number.isSafeInteger(t.at)), installed: (Array.isArray(s.installed) ? s.installed : []).filter((x) => typeof x === "string") };
  } catch { return { v: 1, trusted: [], installed: [] }; }
}
export function save(change: (s: Saved) => void) { const s = saved(); change(s); mkdirSync(configDir(), { recursive: true, mode: 0o700 }); writeAtomic(savedFile(), JSON.stringify(s)); }
export function state(): State | null { try { const s = JSON.parse(readFileSync(stateFile(), "utf8")) as State; return typeof s.pipe === "string" && Array.isArray(s.waiting) ? s : null; } catch { return null; } }

/** Approve one that waits, by its key. */
export function approve(pk: string, how: string) {
  const w = state()?.waiting.find((x) => x.pk === pk);
  if (!w) throw new Error("that editor is no longer waiting: press Connect in it again");
  save((s) => {
    if (s.trusted.length >= MOST) throw new Error("too many editors are approved: remove one first");
    s.trusted = [...s.trusted.filter((t) => t.pk !== pk), { pk, name: w.name, at: Date.now() }];
  });
  activity.note("editor_approved", `${w.name}, ${how}`);
}
export function remove(pk: string) {
  const had = saved().trusted.find((t) => t.pk === pk);
  if (!had) throw new Error("that editor is not approved");
  save((s) => { s.trusted = s.trusted.filter((t) => t.pk !== pk); });
  activity.note("editor_removed", had.name);
}
const open = new Set<Peer>();
export const view = (): EditorView => {
  const { enabled } = editorPolicy(), { trusted } = saved();
  return { enabled, trusted: trusted.map((t) => ({ ...t, on: [...open].some((p) => p.ready && p.auth?.pk === t.pk) })),
    waiting: enabled ? (state()?.waiting ?? []).filter((w) => !trusted.some((t) => t.pk === w.pk)) : [] }; // one just approved is let in a moment later
};

type Answer = (method: string, params: unknown) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
type Peer = { socket: net.Socket; hello: Hello; auth?: Auth; ready?: boolean; code?: string; since: number; busy: number };

/** `where`: for tests. */
export function serve(o: { identity: Pick<Identity, "publicHex" | "sign">; answer: Answer; logger: Pick<Logger, "info" | "warn">; changed?: () => void }) {
  let temp = "";
  const name = `doroko-${randomBytes(16).toString("hex")}`;
  let pipe = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(configDir(), "editor.sock");
  if (process.platform !== "win32") {
    if (Buffer.byteLength(pipe) > 100) { temp = mkdtempSync(join(tmpdir(), "doroko-")); pipe = join(temp, "editor.sock"); } // the system's limit for such a path
    rmSync(pipe, { force: true });
  }
  const write = (error?: string) => {
    const waiting = [...open].filter((p) => p.code && !p.ready).map((p) => ({ pk: p.auth!.pk, name: p.auth!.name, code: p.code!, at: p.since }));
    try { writeAtomic(stateFile(), JSON.stringify({ pid: process.pid, pipe, waiting, ...(error ? { error } : {}) } satisfies State)); } catch { /* the command says that it did not start */ }
    o.changed?.();
  };
  const say = (p: Peer, m: unknown) => { if (!p.socket.destroyed) p.socket.write(JSON.stringify(m) + "\n"); };
  const sig = (p: Peer) => o.identity.sign(editorText("daemon", pipe, p.hello, p.auth!));
  const admit = (p: Peer) => {
    const was = !!p.code;
    p.ready = true; p.code = undefined;
    say(p, { t: "ready", sig: sig(p) });
    activity.note("session_opened", `editor: ${p.auth!.name}`, { who: "editor:" + p.auth!.pk, quietMs: 3600_000 });
    o.logger.info(`editor connected: ${p.auth!.name}`);
    if (was) write(); else o.changed?.();
  };
  const heard = async (p: Peer, line: string) => {
    let m: any;
    try { m = JSON.parse(line); } catch { p.socket.destroy(); return; }
    if (!p.auth) {
      const a = parseAuth(m);
      if (!a || !verifySignature(a.pk, editorText("editor", pipe, p.hello, a), a.sig)) { o.logger.warn("an editor was refused: its message was not signed correctly"); p.socket.destroy(); return; }
      p.auth = a;
      if (saved().trusted.some((t) => t.pk === a.pk)) return admit(p);
      for (const x of open) if (x !== p && x.code && x.auth?.pk === a.pk) x.socket.destroy(); // it asks again
      if ([...open].filter((x) => x.code).length >= MOST_WAITING) { p.socket.destroy(); return; }
      p.code = editorCode(pipe, p.hello, a); p.since = Date.now();
      say(p, { t: "wait", code: p.code, sig: sig(p) });
      o.logger.info(`an editor asks to be approved: ${a.name}`);
      write();
      return;
    }
    if (!p.ready || !Number.isSafeInteger(m?.id) || typeof m.m !== "string") { p.socket.destroy(); return; }
    if (!saved().trusted.some((t) => t.pk === p.auth!.pk)) { p.socket.destroy(); return; }
    if (!EDITOR_METHODS.has(m.m)) return say(p, { id: m.id, ok: false, e: "not available in the editor" });
    if (p.busy >= 16) return say(p, { id: m.id, ok: false, e: "device busy" });
    p.busy++;
    try { const r = await o.answer(m.m, m.p ?? {}); say(p, r.ok ? { id: m.id, ok: true, r: r.result } : { id: m.id, ok: false, e: r.error ?? "failed" }); }
    catch { say(p, { id: m.id, ok: false, e: "failed" }); }
    finally { p.busy--; }
  };
  const server = net.createServer((socket) => {
    if (open.size >= MOST_OPEN) { socket.destroy(); return; }
    const cfg = loadConfig(), app = appUrl(cfg);
    const p: Peer = { socket, since: Date.now(), busy: 0, hello: { t: "hello", v: EDITOR_VERSION, nonce: randomBytes(16).toString("hex"), pk: o.identity.publicHex, name: hostname().slice(0, 60), version: DAEMON_VERSION, dev: cfg.deviceId, ...(app ? { app } : {}) } };
    open.add(p);
    let parts: Buffer[] = [], size = 0;
    socket.on("data", (d: Buffer) => {
      for (let rest = d; rest.length;) {
        const i = rest.indexOf(10), piece = i < 0 ? rest : rest.subarray(0, i);
        size += piece.length;
        if (size > (p.ready ? BIG_LINE : SMALL_LINE)) { socket.destroy(); return; }
        parts.push(Buffer.from(piece));
        if (i < 0) return;
        const line = Buffer.concat(parts).toString("utf8"); parts = []; size = 0; rest = rest.subarray(i + 1);
        void heard(p, line);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => { open.delete(p); if (p.code) write(); else o.changed?.(); });
    say(p, p.hello);
  });
  server.on("error", (e) => { o.logger.warn(`editors cannot connect: ${e.message}`); write(e.message); });
  server.listen(pipe, () => { if (process.platform !== "win32") try { chmodSync(pipe, 0o600); } catch { /* the folder is private already */ } write(); });
  const timer = setInterval(() => {
    const trusted = new Set(saved().trusted.map((t) => t.pk)), now = Date.now();
    for (const p of open) {
      if (!p.auth) { if (now - p.since > AUTH_MS) p.socket.destroy(); }
      else if (p.ready) { if (!trusted.has(p.auth.pk)) p.socket.destroy(); }
      else if (trusted.has(p.auth.pk)) admit(p);
      else if (now - p.since > WAIT_MS) p.socket.destroy();
    }
  }, 500);
  return { pipe, stop: () => {
    clearInterval(timer); server.close();
    for (const p of open) p.socket.destroy();
    open.clear();
    rmSync(stateFile(), { force: true });
    if (temp) rmSync(temp, { recursive: true, force: true }); else if (process.platform !== "win32") rmSync(pipe, { force: true });
  } };
}

/** In the daemon: starts and stops it as its owner says, and keeps the installed extension at this version. */
export function watch(logger: Logger) {
  let on: ReturnType<typeof serve> | undefined, updated = false;
  rmSync(stateFile(), { force: true });
  const look = async () => {
    const want = editorPolicy().enabled;
    if (want === !!on) return;
    if (!want) { on!.stop(); on = undefined; (await import("./assist.ts")).rest(); logger.info("editors on this device can no longer connect"); return; }
    const { identity } = await import("./peerruntime.ts"), { handleRpc } = await import("./rpc.ts");
    on = serve({ identity: identity(), logger, answer: (m, p) => handleRpc(logger, m, p, "editor") });
    logger.info("editors on this device can connect");
    if (!updated) { updated = true; setTimeout(() => void import("./editorinstall.ts").then((i) => i.keepUpdated(logger)).catch(() => {}), 5000); }
  };
  let busy = false;
  const go = () => { if (busy) return; busy = true; void look().catch((e) => logger.warn(`editors cannot connect: ${e}`)).finally(() => { busy = false; }); };
  go();
  return setInterval(go, 1000);
}
