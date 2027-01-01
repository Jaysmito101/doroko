import * as account from "./account.ts";
import { approve, remove, saved, state } from "./editor.ts";
import { editors, install, uninstall } from "./editorinstall.ts";
import { editorPolicy } from "./policy.ts";
import { setKey } from "./policycli.ts";
import { runningDaemon } from "./status.ts";

const USAGE = "usage: doroko vscode [on | off | list | remove <number>]";
/** The running daemon's pipe, once it is there. */
async function ready() {
  for (let i = 0; i < 40; i++) {
    const d = runningDaemon(), s = state();
    if (!d) throw new Error("Doroko is not running on this device. Start it with: doroko start");
    if (s?.pid === d.pid) { if (s.error) throw new Error(`editors cannot connect: ${s.error}`); return; }
    await Bun.sleep(250);
  }
  throw new Error("it did not start. See: doroko logs");
}
const list = () => saved().trusted.map((t, i) => `  ${i + 1}. ${t.name}, approved ${new Date(t.at).toLocaleDateString()}`).join("\n");

/** `doroko vscode`: turn it on, install the extension in the editors here, and approve the one that connects. */
export async function vscodeCmd([word, arg, ...more]: string[]) {
  if (more.length || (word && !["on", "off", "list", "remove"].includes(word)) || (arg !== undefined) !== (word === "remove")) throw new Error(USAGE);
  if (word === "list") { console.log(`Editors can connect: ${editorPolicy().enabled ? "yes" : "no (turn it on: doroko vscode)"}\n${list() || "  none approved yet"}`); return; }
  if (word === "remove") { const t = saved().trusted[Number(arg) - 1]; if (!t) throw new Error("no such number. See: doroko vscode list"); remove(t.pk); console.log(`${t.name} can no longer connect.`); return; }
  if (word === "off") {
    setKey("editor.enabled", "off");
    for (const ed of editors().filter((e) => saved().installed.includes(e.id))) { await uninstall(ed); console.log(`Removed the extension from ${ed.name}.`); }
    console.log("Editors on this device can no longer connect."); return;
  }
  if (!account.pinned()) throw new Error("this device belongs to no account yet. Add it first: Doroko shows the command under Devices → Add device");
  setKey("editor.enabled", "on");
  await ready();
  const all = editors(); let done = 0;
  for (const ed of all) {
    process.stdout.write(`Installing the extension in ${ed.name}... `);
    try { await install(ed); done++; console.log("done"); } catch (e) { console.log(`failed: ${e instanceof Error ? e.message : e}`); }
  }
  if (!all.length) throw new Error("no VS Code, Cursor, Windsurf or VSCodium was found on this device");
  if (!done) { process.exitCode = 1; return; }
  if (word === "on" || !process.stdin.isTTY) { console.log("\nOpen Doroko in the editor's side bar and press Connect. Then approve it on this device's page in Doroko, or with: doroko vscode"); return; }
  const had = new Set(saved().trusted.map((t) => t.pk));
  if (had.size) console.log(`\nApproved already:\n${list()}`);
  console.log(`\nOpen Doroko in the editor's side bar and press Connect. ${had.size ? "To stop waiting" : "Waiting for it; to stop"}: Ctrl+C`);
  const asked = new Set<string>();
  for (const until = Date.now() + 10 * 60_000; Date.now() < until; await Bun.sleep(400)) {
    if (saved().trusted.some((t) => !had.has(t.pk))) { console.log("Approved. The editor is connected."); return; }
    const w = state()?.waiting.find((x) => !asked.has(x.code));
    if (!w) continue;
    asked.add(w.code);
    if (!confirm(`\n${w.name} wants to connect. Does it show this code?\n\n    ${w.code}\n\nApprove it? It can then read your chats here and have agents work.`)) { console.log("Not approved."); continue; }
    approve(w.pk, "in a terminal"); console.log("Approved. The editor is connected."); return;
  }
  console.log("Nothing connected. Run doroko vscode again when you are ready.");
}
