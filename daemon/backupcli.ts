import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { backupName, checkPassword, cleanPassword, newPassword, newSalt, partKey, passwordKey } from "../shared/backup.ts";
import * as account from "./account.ts";
import * as activity from "./activity.ts";
import { lookAt, partsOf, type Part, plainName, restorePart, writePart } from "./backup.ts";
import { enrolled, loadConfig } from "./config.ts";
import { configDir } from "./paths.ts";
import * as peerruntime from "./peerruntime.ts";
import { isInside } from "./policy.ts";
import { startDaemon, stopDaemon } from "./service.ts";
import { pidAlive, readStatus, runningDaemon } from "./status.ts";

/** `doroko backup` and `doroko restore`: see daemon/backup.ts. */
const BACKUP_USAGE = "usage: doroko backup [file] [--password-file <file>]";
const RESTORE_USAGE = "usage: doroko restore <file> [--list] [--device <name or id>] [--keys] [--yes] [--password-file <file>]";
const size = (n: number) => n < 1024 * 1024 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

function parse(args: string[], flags: string[], values: string[], usage: string) {
  const on = new Set<string>(), val = new Map<string, string>(), rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (flags.includes(a)) on.add(a);
    else if (values.includes(a) && args[i + 1]) val.set(a, args[++i]!);
    else if (a.startsWith("--")) throw new Error(usage);
    else rest.push(a);
  }
  if (rest.length > 1) throw new Error(usage);
  return { on, val, file: rest[0] };
}

/** Typed without showing it, and never taken from the command line, where other programs and the shell's history see it. */
async function ask(question: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) throw new Error("run this in a terminal, or give the password with --password-file <file>");
  process.stdout.write(question);
  input.setRawMode(true); input.resume(); input.setEncoding("utf8");
  try {
    return await new Promise<string>((done, fail) => {
      let typed = "";
      const on = (text: string) => {
        if (text.startsWith("\x1b") && !text.startsWith("\x1b[200~")) return; // arrows and the like
        for (const c of text.replace(/\x1b\[20[01]~/g, "")) {
          if (c === "\x03") { input.off("data", on); return fail(new Error("cancelled")); }
          if (c === "\r" || c === "\n") { input.off("data", on); return done(typed); }
          if (c === "\x7f" || c === "\b") typed = [...typed].slice(0, -1).join("");
          else if (c >= " ") typed += c;
        }
      };
      input.on("data", on);
    });
  } finally { input.setRawMode(false); input.pause(); process.stdout.write("\n"); }
}
const fromFile = (f: string) => readFileSync(f, "utf8").replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
function me(): { id: string; name: string } {
  const id = enrolled() ? loadConfig().deviceId : "";
  try { if (account.pinned()) { const d = peerruntime.replica().settings([]).find((x) => x.id === id); if (d) return { id, name: d.name }; } } catch { /* its own name does */ }
  return { id, name: plainName() };
}

export async function backupCmd(args: string[]) {
  const { val, file } = parse(args, [], ["--password-file"], BACKUP_USAGE), device = me();
  let to = resolve(file ?? ".");
  if (existsSync(to) && statSync(to).isDirectory()) to = join(to, backupName(device.name));
  if (existsSync(to)) throw new Error(`${to} exists already`);
  if (!existsSync(dirname(to))) throw new Error(`there is no folder ${dirname(to)}`);
  if (existsSync(configDir()) && isInside(realpathSync(configDir()), realpathSync(dirname(to)))) throw new Error("that is Doroko's own folder, which goes when Doroko is removed: save the backup somewhere else");
  let password = "", made = false;
  const given = val.get("--password-file");
  if (given) password = checkPassword(fromFile(given));
  else {
    password = await ask("Password for this backup (Enter: make one): ");
    if (!password.trim()) { password = newPassword(); made = true; }
    else { password = checkPassword(password); if (cleanPassword(await ask("The same again: ")) !== password) throw new Error("those were not the same"); }
  }
  const salt = newSalt(), part = newSalt(), temp = to + ".part";
  const r = await writePart(temp, { key: partKey(await passwordKey(password, salt), part), salt, part, keys: true, device });
  if (existsSync(to)) { rmSync(temp, { force: true }); throw new Error(`${to} exists already`); }
  renameSync(temp, to);
  activity.note("backup_made", "On the device, with its keys");
  console.log(`Saved ${r.files} files (${size(statSync(to).size)}) to ${to}`);
  if (made) console.log(`\nIts password, shown only now:\n\n  ${password}\n`);
  console.log(`${made ? "" : "\n"}Keep the password: nobody can open the backup without it. Keep the file private too: it holds this device's own keys.`);
  console.log("Not in it: your repositories with the working copies of cards, and what the coding agents keep themselves (such as ~/.claude and ~/.codex).");
  if (r.left.length) { console.log(`\nCould NOT be read, so they are missing:\n${r.left.slice(0, 20).map((x) => "  " + x).join("\n")}${r.left.length > 20 ? `\n  and ${r.left.length - 20} more` : ""}`); process.exitCode = 2; }
}

export async function restoreCmd(args: string[]) {
  const { on, val, file } = parse(args, ["--list", "--yes", "--keys"], ["--password-file", "--device"], RESTORE_USAGE);
  if (!file) throw new Error(RESTORE_USAGE);
  const path = resolve(file), parts = partsOf(path), given = val.get("--password-file");
  const password = given ? fromFile(given) : await ask("Password of the backup: ");
  const keys = new Map<string, Uint8Array>(), all: { part: Part; key: Uint8Array; about: Awaited<ReturnType<typeof lookAt>> }[] = [];
  for (const part of parts) {
    const key = keys.get(part.header.salt) ?? await passwordKey(password, part.header.salt); keys.set(part.header.salt, key);
    all.push({ part, key, about: await lookAt(path, part, key) });
  }
  const line = (x: typeof all[number]) => `  ${x.about.device.name.replace(/[\x00-\x1f\x7f]/g, "")}  (${x.about.device.id || "no id"}, ${new Date(x.about.at).toLocaleString()}, Doroko ${x.about.version}${x.about.keys ? ", with its keys" : ""})`;
  if (on.has("--list")) { console.log(["In this backup:", ...all.map(line)].join("\n")); return; }
  const mine = enrolled() ? loadConfig().deviceId : "", want = val.get("--device");
  const fit = want ? all.filter((x) => x.about.device.id === want || x.about.device.name.toLowerCase() === want.toLowerCase()) : all.length === 1 ? all : all.filter((x) => x.about.device.id === mine);
  if (fit.length !== 1) throw new Error(`choose which device to restore here with --device <name or id>:\n${all.map(line).join("\n")}`);
  const one = fit[0]!, pinned = !!account.pinned(), useKeys = one.about.keys && (on.has("--keys") || !pinned), other = one.about.device.id !== mine;
  if (on.has("--keys") && !one.about.keys) throw new Error("this backup has no keys in it: only one made with `doroko backup` on the device does");
  if (!on.has("--yes")) {
    console.log(`Restores here:\n${line(one)}\n`);
    console.log("- What Doroko has on this device now is replaced, and kept in a folder beside it.");
    console.log("- Running agents and terminals on this device are stopped.");
    console.log("- The permissions of the backup (doroko policy) apply again.");
    console.log(useKeys ? "- This device becomes the one in the backup, with its keys. The old one must not run Doroko any more." : "- This device keeps its own keys and its place in your account.");
    if (other && !useKeys) console.log("- It is the backup of another device. If that one is still in use, its agents and tasks will exist twice.");
    if (!confirm("\nContinue?")) { console.log("cancelled"); return; }
  }
  const ran = !!runningDaemon();
  const r = await restorePart(path, one.part, one.key, !useKeys, async () => {
    const st = readStatus();
    if (ran) console.log(await stopDaemon());
    if (st && st.pid !== process.pid && ran && pidAlive(st.pid)) throw new Error("the daemon does not stop. Stop it with `doroko stop` and try again");
  }).catch((e) => { if (ran && !runningDaemon()) console.log(startDaemon()); throw e; });
  if (r.settings) {
    try { peerruntime.replica().take(r.settings); } catch (e) { console.log(`The settings your devices share stay as they are here: ${e instanceof Error ? e.message : e}`); }
    rmSync(dirname(r.settings), { recursive: true, force: true });
  }
  activity.note("backup_restored", `${one.about.device.name}, from ${new Date(one.about.at).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  console.log(`Restored ${r.files} files.`);
  if (r.left.length) { console.log(`Left out, because of their names:\n${r.left.slice(0, 20).map((x) => "  " + x.replace(/[\x00-\x1f\x7f]/g, "?")).join("\n")}${r.left.length > 20 ? `\n  and ${r.left.length - 20} more` : ""}`); process.exitCode = 2; }
  if (r.aside.length) console.log(`\nWhat was here before is kept in:\n${r.aside.map((x) => "  " + x).join("\n")}\nDelete it when everything works.`);
  if (enrolled() && account.pinned()) console.log("\n" + startDaemon());
  else console.log("\nThis device belongs to no account yet. Add it: Doroko shows the command under Devices → Add device.");
}
