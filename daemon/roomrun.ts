import { isDev } from "./service.ts";
import { roomAppend, roomDelete, roomFiles, roomPath, roomText, roomWrite } from "./rooms.ts";

/**
 * What an agent runs in its own room (daemon/rooms.ts): JavaScript. It runs in QuickJS compiled to WebAssembly, an engine
 * with no files, network, processes or timers of its own: it can do nothing but compute and call the few functions given to it below, which are
 * the room's own actions. All of it happens in a process of its own, so that a runaway script ends with that process.
 */
export const RUN = { ms: 10_000, memory: 64 * 1024 * 1024, output: 16_000 } as const;
export type RoomRun = { root: string; /** Less than RUN.ms. */ ms?: number; /** The person switched learning off: the notes stay as they are. */ keepNotes?: boolean; code: string };
export type RoomResult = { ok: boolean; output?: string; result?: unknown; more?: boolean; error?: string };

async function js(root: string, code: string, ms: number, keepNotes = false): Promise<RoomResult> {
  const [{ newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline }, variant] = await Promise.all([import("quickjs-emscripten-core"), import("@jitl/quickjs-singlefile-cjs-release-sync")]);
  const engine = await newQuickJSWASMModuleFromVariant(variant.default as never), runtime = engine.newRuntime();
  runtime.setMemoryLimit(RUN.memory); runtime.setMaxStackSize(512 * 1024); runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + ms));
  const vm = runtime.newContext(); let output = "", more = false;
  const mine = (p: string) => { if (keepNotes && /^notes\//i.test(roomPath(p))) throw new Error("the person switched learning off: your notes stay as they are"); return p; };
  const print = (s: string) => { if (output.length + s.length > RUN.output) more = true; output = (output + s).slice(0, RUN.output); };
  // Only text crosses over, both ways, as JSON: nothing in there ever holds an object of ours.
  const bridge = vm.newFunction("call", (what, args) => {
    let answer: unknown;
    try {
      const a = JSON.parse(vm.getString(args)) as any[], s = (i: number) => String(a[i] ?? "");
      switch (vm.getString(what)) {
        case "print": print(s(0) + "\n"); break;
        case "list": answer = roomFiles(root).files.map((f) => ({ path: f.path, size: f.size })); break;
        case "read": answer = roomText(root, s(0)); break;
        case "write": answer = roomWrite(root, mine(s(0)), s(1)); break;
        case "append": answer = roomAppend(root, mine(s(0)), s(1)); break;
        case "remove": answer = roomDelete(root, mine(s(0))); break;
        default: throw new Error("unknown function");
      }
      return vm.newString(JSON.stringify({ v: answer ?? null }));
    } catch (e) { return vm.newString(JSON.stringify({ e: (e as Error).message })); }
  });
  vm.setProp(vm.global, "__call", bridge); bridge.dispose();
  const ready = vm.evalCode(`(() => { const raw = globalThis.__call; delete globalThis.__call;
    const call = (what, ...a) => { const r = JSON.parse(raw(what, JSON.stringify(a))); if (r.e !== undefined) throw new Error(r.e); return r.v; };
    const show = (x) => typeof x === "string" ? x : x instanceof Error ? x.name + ": " + x.message : JSON.stringify(x) ?? String(x);
    const log = (...a) => { call("print", a.map(show).join(" ")); };
    globalThis.console = { log, info: log, warn: log, error: log };
    globalThis.room = Object.freeze({ list: () => call("list"), read: (p) => call("read", p), write: (p, t) => call("write", p, String(t)), append: (p, t) => call("append", p, String(t)), remove: (p) => call("remove", p) });
  })()`);
  vm.unwrapResult(ready).dispose();
  const done = vm.evalCode(code, "room.js"), out = output ? { output } : {};
  if (done.error) {
    const e = vm.dump(done.error) as { name?: string; message?: string; stack?: string } | string;
    const text = typeof e === "string" ? e : `${e?.name ?? "Error"}: ${e?.message ?? ""}${e?.stack ? `\n${e.stack.trim()}` : ""}`;
    return { ok: false, output, error: /interrupted/.test(text) ? `stopped after ${ms / 1000} seconds` : text.slice(0, 1500), ...(more ? { more } : {}) };
  }
  const result = vm.dump(done.value), text = JSON.stringify(result) ?? "";
  return { ok: true, ...out, ...(result === undefined ? {} : { result: text.length > RUN.output ? text.slice(0, RUN.output) : result }), ...(more || text.length > RUN.output ? { more: true } : {}) };
}

/** In the process of its own: one request on stdin, one answer on stdout. */
export async function roomRunMain(): Promise<void> {
  const awake = setInterval(() => {}, 1000); // reading stdin does not keep Bun running by itself
  try {
    const q = JSON.parse(await Bun.stdin.text()) as RoomRun;
    const r = await js(q.root, q.code, q.ms ?? RUN.ms, q.keepNotes);
    process.stdout.write(JSON.stringify(r, (_k, v) => typeof v === "bigint" ? String(v) : v));
  } catch (e) { process.stdout.write(JSON.stringify({ ok: false, error: (e as Error).message.slice(0, 1500) })); }
  finally { clearInterval(awake); }
}

/** The program again, as `doroko room-run` (main.ts). */
export const runner = { cmd: (): string[] => isDev ? [process.execPath, Bun.main, "room-run"] : [process.execPath, "room-run"] };
/** Run it, from the daemon. It gets no environment of ours beyond where things are. */
export async function runInRoom(q: RoomRun): Promise<RoomResult> {
  const env: Record<string, string> = {};
  for (const k of ["HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_CONFIG_HOME", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  const p = Bun.spawn(runner.cmd(), { cwd: q.root, env, stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true });
  const timer = setTimeout(() => p.kill(9), (q.ms ?? RUN.ms) + (q.ms ? 1500 : 5000));
  try {
    p.stdin.write(JSON.stringify(q)); await p.stdin.end();
    const text = await new Response(p.stdout).text(); await p.exited;
    try { return JSON.parse(text) as RoomResult; } catch { return { ok: false, error: "it was stopped: it took too long or too much memory" }; }
  } finally { clearTimeout(timer); }
}
