import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./paths.ts";
import { homedir, platform } from "node:os";
import * as workspaces from "./workspaces.ts";
import type { Logger } from "./log.ts";
import { agentPolicy, ownerPolicy, terminalPolicy } from "./policy.ts";
import { notAllowed } from "./peerpolicy.ts";
import { shellsAvailable } from "./terminal.ts";

/**
 * One command, run on this device for an agent on another of the person's devices (the person approved it THERE, seeing the exact command).
 * It is only reachable through the end-to-end encrypted peer channel (daemon/peer.ts), never from the dashboard or as a plain request, and nothing runs
 * unless the owner of THIS device has said yes locally:
 *   doroko policy set agents.remoteShell on     (default off; messages to agents are a separate switch: agents.remoteMessages)
 * The remote shell must also be on (`doroko terminal on`) and the device must not be read-only: it is the same capability as the dashboard's shell.
 * No input is given to the command, its output is capped, it is killed after `timeout` seconds, and one runs at a time.
 */
/**
 * Every remote command is written to a file that stays on THIS device (remote-commands.log): the daemon's normal log is shipped to the server,
 * and the server must never see a command or its output. Kept to about 1 MB (the oldest half goes first).
 */
const AUDIT_MAX = 1_000_000;
function audit(line: string) {
  try {
    const file = join(configDir(), "remote-commands.log");
    try { if (statSync(file).size > AUDIT_MAX) writeFileSync(file, readFileSync(file, "utf8").slice(-AUDIT_MAX / 2)); } catch { /* none yet */ }
    appendFileSync(file, `${new Date().toISOString()} ${line.replace(/\r?\n/g, "\\n")}\n`, { mode: 0o600 });
  } catch { /* the command still runs; the log line below says it did */ }
}
const OUTPUT_CAP = 32 * 1024; // per stream: the encrypted reply must fit the 256 KB a message to a device may be
let running = false;

export type ShellParams = { command: string; shell?: string; ws?: string; timeout: number; from?: string; dry?: boolean };
export type ShellResult = {
  shell: string; cwd: string; exitCode: number | null; timedOut: boolean; truncated: boolean; ms: number; stdout: string; stderr: string;
};

export function pickShell(want: string | undefined) {
  const all = shellsAvailable();
  if (want) { const s = all.find((x) => x.id === want); if (!s) throw new Error(`no shell "${want}" on this device (available: ${all.map((x) => x.id).join(", ") || "none"})`); return s; }
  const order = platform() === "win32" ? ["pwsh", "powershell", "cmd"] : ["bash", "zsh", "sh"];
  for (const id of order) { const s = all.find((x) => x.id === id); if (s) return s; }
  if (all[0]) return all[0];
  throw new Error("this device has no shell Doroko can use");
}

/** How a shell runs ONE command and exits (the interactive arguments the terminal uses would wait for input). */
export function oneShot(id: string, exe: string, command: string): string[] {
  if (id === "pwsh" || id === "powershell") return [exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command];
  if (id === "cmd") return [exe, "/D", "/Q", "/C", command];
  return [exe, "-c", command]; // bash, zsh, fish, sh
}

const clean = (b: Uint8Array) => new TextDecoder("utf-8", { fatal: false }).decode(b).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");

function killTree(proc: Bun.Subprocess) {
  try {
    // not spawnSync: blocking here would stall the daemon, and every direct connection running in it, until taskkill returns
    if (platform() === "win32") Bun.spawn(["taskkill", "/PID", String(proc.pid), "/T", "/F"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    else { Bun.spawn(["pkill", "-KILL", "-P", String(proc.pid)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); proc.kill("SIGKILL"); }
  } catch { /* the process may already be gone */ }
}

async function collect(stream: ReadableStream<Uint8Array> | undefined, state: { bytes: number; cut: boolean }): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
    if (done) break;
    if (!value) continue;
    const room = OUTPUT_CAP - state.bytes;
    if (room > 0) { chunks.push(value.length > room ? value.subarray(0, room) : value); state.bytes += Math.min(room, value.length); }
    if (value.length > room) state.cut = true; // keep reading so the command is never blocked on a full pipe
  }
  return Buffer.concat(chunks);
}

export async function run(logger: Logger, p: ShellParams): Promise<ShellResult | { ok: true; shell: string; cwd: string; workspace?: string }> {
  if (!agentPolicy().remoteShell) throw new Error(notAllowed("run commands", "agents.remoteShell"));
  if (!terminalPolicy().enabled) throw new Error("the remote shell is turned off on this device (turn it on there with: doroko terminal on)");
  if (ownerPolicy().readOnly) throw new Error("this device is read-only, so commands cannot be run on it (the owner can change that there: doroko readonly off)");
  const shell = pickShell(p.shell);
  let cwd = homedir(), wsName: string | undefined;
  if (p.ws) { try { const w = workspaces.get(p.ws); cwd = w.path; wsName = w.name; } catch { throw new Error(`no workspace "${p.ws}" on this device`); } }
  if (p.dry) return { ok: true, shell: shell.label, cwd: wsName ? `workspace "${wsName}"` : "the home folder", ...(wsName ? { workspace: wsName } : {}) };
  if (running) throw new Error("device busy: another remote command is still running here");
  running = true;
  const t0 = Date.now();
  audit(`from "${p.from ?? "another device"}" in ${shell.id}, ${wsName ? `workspace "${wsName}"` : "home folder"}: ${p.command.slice(0, 1200)}`);
  logger.info(`remote shell: an agent on ${p.from ?? "another device"} runs a command (${p.command.length} chars; the command itself is in remote-commands.log, on this device only)`);
  try {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("DOROKO_")) env[k] = v; // never hand the daemon's own settings to a command
    const proc = Bun.spawn(oneShot(shell.id, shell.exe, p.command), { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(proc); }, p.timeout * 1000);
    const out = { bytes: 0, cut: false }, errs = { bytes: 0, cut: false };
    const [so, se] = await Promise.all([collect(proc.stdout as ReadableStream<Uint8Array>, out), collect(proc.stderr as ReadableStream<Uint8Array>, errs)]);
    const code = await proc.exited;
    clearTimeout(timer);
    const result: ShellResult = { shell: shell.id, cwd: wsName ? `workspace "${wsName}"` : "the home folder", exitCode: timedOut ? null : code, timedOut, truncated: out.cut || errs.cut, ms: Date.now() - t0, stdout: clean(so), stderr: clean(se) };
    audit(`  -> ${timedOut ? "timed out" : `exit ${code}`} in ${result.ms} ms`);
    logger.info(`remote shell finished (${timedOut ? "timed out" : `exit ${code}`}, ${result.ms} ms)`);
    return result;
  } finally { running = false; }
}
