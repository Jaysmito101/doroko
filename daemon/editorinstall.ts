import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { EDITOR_FILE, EDITOR_ID } from "../shared/editor.ts";
import { cmpVersion, DAEMON_VERSION } from "../shared/version.ts";
import { save, saved } from "./editor.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import { isDev } from "./service.ts";

/**
 * The extension comes inside this program (scripts/build-daemon.ts), so the signature of the release covers it and it always fits the
 * daemon: `doroko vscode` installs it with the editor's own command, and after an update the daemon does that again where it was installed.
 */
const win = platform() === "win32", mac = platform() === "darwin";
type Known = { id: string; name: string; cmd: string; /** Folder names below where Windows and macOS keep programs. */ win: string; mac: string };
const KNOWN: Known[] = [
  { id: "code", name: "VS Code", cmd: "code", win: "Microsoft VS Code/bin", mac: "Visual Studio Code" },
  { id: "code-insiders", name: "VS Code Insiders", cmd: "code-insiders", win: "Microsoft VS Code Insiders/bin", mac: "Visual Studio Code - Insiders" },
  { id: "cursor", name: "Cursor", cmd: "cursor", win: "cursor/resources/app/bin", mac: "Cursor" },
  { id: "windsurf", name: "Windsurf", cmd: "windsurf", win: "Windsurf/bin", mac: "Windsurf" },
  { id: "codium", name: "VSCodium", cmd: "codium", win: "VSCodium/bin", mac: "VSCodium" },
];
export type Editor = { id: string; name: string; bin: string };
/** The editors on this computer. Always looked up anew: no path to a program is kept anywhere. */
export function editors(): Editor[] {
  const e = process.env, file = (k: Known) => win ? k.cmd + ".cmd" : k.cmd;
  return KNOWN.flatMap((k) => {
    const dirs = [
      ...(win ? [join(e.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Programs"), e.ProgramFiles ?? "C:\\Program Files"].map((d) => join(d, k.win)) : []),
      ...(mac ? ["/Applications", join(homedir(), "Applications")].map((d) => join(d, k.mac + ".app/Contents/Resources/app/bin")) : []),
      ...(e.PATH ?? "").split(delimiter).filter((d) => d && /^([A-Za-z]:|[\\/])/.test(d)), ...(win ? [] : ["/usr/local/bin", "/usr/bin", "/snap/bin", "/opt/homebrew/bin"]),
    ];
    const bin = dirs.map((d) => join(d, file(k))).find((p) => existsSync(p));
    return bin ? [{ id: k.id, name: k.name, bin }] : [];
  });
}
async function run(ed: Editor, args: string[]): Promise<{ ok: boolean; out: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ELECTRON_|VSCODE_|DOROKO_)/.test(k))) as Record<string, string>; // as from a terminal outside any editor
  const p = Bun.spawn([ed.bin, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true }), t = setTimeout(() => p.kill(), 90_000);
  try { const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); return { ok: code === 0, out: (out + err).trim() }; } finally { clearTimeout(t); }
}
async function packed(): Promise<Uint8Array> {
  const own = Bun.embeddedFiles.find((f) => (f as Blob & { name?: string }).name?.endsWith(EDITOR_FILE));
  if (own) return new Uint8Array(await own.arrayBuffer());
  const made = join(dirname(Bun.main), "../dist/vscode", EDITOR_FILE);
  if (isDev && existsSync(made)) return readFileSync(made);
  throw new Error("this build of Doroko has no extension in it");
}
/** Its version there, or null. */
export async function versionIn(ed: Editor, more: string[] = []): Promise<string | null> {
  const r = await run(ed, [...more, "--list-extensions", "--show-versions"]);
  return r.out.split(/\r?\n/).map((l) => l.trim().toLowerCase()).find((l) => l.startsWith(EDITOR_ID + "@"))?.slice(EDITOR_ID.length + 1) ?? null;
}
export async function install(ed: Editor, more: string[] = []) {
  const dir = join(configDir(), "editor-tmp"), file = join(dir, EDITOR_FILE);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, await packed(), { mode: 0o600 });
    const r = await run(ed, [...more, "--install-extension", file, "--force"]);
    if (!r.ok || await versionIn(ed, more) !== DAEMON_VERSION) throw new Error(r.out.split(/\r?\n/).slice(-3).join(" ").slice(0, 300) || "the editor did not install it");
  } finally { rmSync(dir, { recursive: true, force: true }); }
  if (!more.length) save((s) => { s.installed = [...new Set([...s.installed, ed.id])]; });
}
export async function uninstall(ed: Editor) { if (await versionIn(ed)) await run(ed, ["--uninstall-extension", EDITOR_ID]); save((s) => { s.installed = s.installed.filter((x) => x !== ed.id); }); }

/** After an update of Doroko. Where the person removed the extension it stays away. */
export async function keepUpdated(logger: Pick<Logger, "info" | "warn">) {
  const had = saved().installed;
  if (!had.length) return;
  for (const ed of editors().filter((e) => had.includes(e.id))) {
    try {
      const v = await versionIn(ed);
      if (!v) { save((s) => { s.installed = s.installed.filter((x) => x !== ed.id); }); continue; }
      if (cmpVersion(v, DAEMON_VERSION) >= 0) continue;
      await install(ed);
      logger.info(`the extension in ${ed.name} is now v${DAEMON_VERSION}`);
    } catch (e) { logger.warn(`the extension in ${ed.name} could not be updated: ${e instanceof Error ? e.message : e}`); }
  }
}
