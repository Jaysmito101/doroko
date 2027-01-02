// The extension in a real VS Code: a daemon and an editor of their own (folders in temp; nothing of yours is touched), installed as `doroko vscode`
// does it, approved as the command does it, and then used: a chat with the stand-in agent, a question answered, a selection asked about, a file
// opened. Opens a window for about half a minute. Optional like ui-check.ts: without VS Code it exits 0.   SHOTS=folder keeps pictures.
//   bun scripts/vscode-check.ts
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildVscode } from "./build-vscode.ts";
import { ed25519 } from "@noble/curves/ed25519.js";
import { credText } from "../shared/account.ts";

const root = join(import.meta.dir, ".."), win = process.platform === "win32", tmp = mkdtempSync(join(tmpdir(), "dk-vsc-")), home = join(tmp, "home"), proj = join(home, "my-project"), fake = join(tmp, "bin");
const { editors, install, versionIn } = await import("../daemon/editorinstall.ts");
const found = editors().find((e) => e.id === "code");
if (!found) { console.log("vscode-check skipped: VS Code is not installed"); process.exit(0); }
const exe = process.env.DOROKO_VSCODE_EXE ?? (win ? join(dirname(found.bin), "..", "Code.exe") : process.platform === "darwin" ? join(dirname(found.bin), "../../../MacOS/Electron") : "/usr/share/code/code");
if (!existsSync(exe)) { console.log(`vscode-check skipped: no program at ${exe}`); process.exit(0); }

for (const d of [home, fake, join(proj, "src")]) mkdirSync(d, { recursive: true });
Object.assign(process.env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, DOROKO_TASK: "DorokoVscodeNoSuchTask", DOROKO_UNSUPERVISED: "1" });
for (const k of Object.keys(process.env)) if (/^(ELECTRON_|VSCODE_|DOROKO_(BRIDGE|SITE|RELEASE))/.test(k)) delete process.env[k];
const { configDir } = await import("../daemon/paths.ts"), ed = await import("../daemon/editor.ts"), { setKey, setAgents } = await import("../daemon/policycli.ts"), { DAEMON_VERSION } = await import("../shared/version.ts");
if (!configDir().startsWith(tmp)) throw new Error("not isolated");
let passed = 0, failed = 0;
const ok = (c: unknown, name: string, more: unknown = "") => { if (c) { passed++; console.log("PASS", name); } else { failed++; console.log("FAIL", name, typeof more === "string" ? more.slice(0, 900) : JSON.stringify(more)?.slice(0, 900)); } };
const until = async (f: () => unknown, ms = 20_000) => { for (const t = Date.now(); Date.now() - t < ms; await Bun.sleep(100)) try { const v = await f(); if (v) return v; } catch { /* not yet */ } return null; };

const code = ["export function area(width: number, height: number) {", "  return width * height;", "}", "", "console.log(area(3, 4));", ""].join("\n");
writeFileSync(join(proj, "src", "area.ts"), code);
for (const a of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "feat: the area"]]) Bun.spawnSync(["git", ...a], { cwd: proj });
mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "config.json"), JSON.stringify({ deviceId: "vscode-check", app: "https://app.example" }));
writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "wsproject", name: "my-project", path: proj }]));
{ // an account of its own
  const sk = ed25519.utils.randomSecretKey(), acct = Buffer.from(ed25519.getPublicKey(sk)).toString("hex"), { loadIdentity } = await import("../daemon/identity.ts");
  const body = { v: 1 as const, acct, kind: "device" as const, pk: loadIdentity(configDir()).publicHex, dev: "vscode-check", label: "check", iat: Date.now() };
  writeFileSync(join(configDir(), "account.json"), JSON.stringify({ v: 1, acct, cred: { ...body, sig: Buffer.from(ed25519.sign(new TextEncoder().encode(credText(body)), sk)).toString("hex") } }));
}
setKey("editor.enabled", "on"); setAgents({ enabled: true });
const builds = [buildVscode(), Bun.spawn([process.execPath, "build", "--compile", join(root, "scripts/fake-agent.ts"), "--outfile", join(fake, "claude" + (win ? ".exe" : ""))], { cwd: root, stdout: "ignore", stderr: "inherit" }).exited];
await Promise.all(builds);
const env = { ...process.env, PATH: fake + (win ? ";" : ":") + process.env.PATH } as Record<string, string>;
const daemon = Bun.spawn([process.execPath, "--preload", "./scripts/no-lan.ts", "daemon/main.ts", "run"], { cwd: root, env, stdout: "ignore", stderr: "inherit" });
const data = join(tmp, "data"), exts = join(tmp, "exts"), apart = ["--user-data-dir", data, "--extensions-dir", exts];
mkdirSync(join(data, "User"), { recursive: true });
writeFileSync(join(data, "User", "settings.json"), JSON.stringify({ "workbench.startupEditor": "none", "telemetry.telemetryLevel": "off", "update.mode": "none", "extensions.autoUpdate": false, "security.workspace.trust.enabled": false, "window.titleBarStyle": "custom", "workbench.colorTheme": "Default Dark Modern", "chat.disableAIFeatures": true, "doroko.suggestions.agent": "claude-code", "doroko.suggestions.delay": 300, "git.openRepositoryInParentFolders": "never", "workbench.secondarySideBar.defaultVisibility": "hidden", "workbench.welcomePage.walkthroughs.openOnInstall": false }));
let app: Bun.Subprocess | undefined;
try {
  const dist = join(root, "dist/vscode/doroko-vscode.vsix"); ok(existsSync(dist), "the extension is built");
  await install(found, apart); ok(await versionIn(found, apart) === DAEMON_VERSION, "VS Code installs it, as this version");
  ok(await until(() => ed.state()?.pipe), "the daemon waits for editors");

  const port = 9300 + Math.floor(Math.random() * 500);
  app = Bun.spawn([exe, ...apart, `--remote-debugging-port=${port}`, "--new-window", "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust", "--password-store=basic", proj, "--goto", join(proj, "src", "area.ts") + ":1"], { env, stdout: "ignore", stderr: "ignore" });
  const targets = async () => await (await fetch(`http://127.0.0.1:${port}/json`)).json() as { type: string; url: string; webSocketDebuggerUrl: string }[];
  const attach = async (pick: (t: { type: string; url: string }) => boolean) => {
    const t = await until(async () => (await targets()).find(pick), 40_000) as { webSocketDebuggerUrl: string } | null;
    if (!t) throw new Error("no such page: " + JSON.stringify((await targets()).map((x) => [x.type, x.url.slice(0, 90)])));
    const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let n = 0; const wait = new Map<number, (v: any) => void>(), frames = new Map<number, string>(), errors: string[] = [];
    ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id) { wait.get(m.id)?.(m); wait.delete(m.id); }
      if (m.method === "Runtime.executionContextCreated") frames.set(m.params.context.id, m.params.context.origin); if (m.method === "Runtime.executionContextDestroyed") frames.delete(m.params.executionContextId);
      if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text); };
    const send = (method: string, params: object = {}) => new Promise<any>((r, j) => { const id = ++n, late = setTimeout(() => j(new Error(`no answer to ${method} ${JSON.stringify(params).slice(0, 160)}`)), 15_000); wait.set(id, (v) => { clearTimeout(late); r(v); }); ws.send(JSON.stringify({ id, method, params })); });
    await send("Runtime.enable");
    const ev = async (expression: string, contextId?: number) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, ...(contextId ? { contextId } : {}) })).result?.result?.value;
    return { send, ev, frames, errors };
  };
  const main = await attach((t) => t.type === "page" && t.url.includes("workbench"));
  const key = async (k: string, mods = 0, text?: string) => { const c = k.length === 1 ? { key: k, code: "Key" + k.toUpperCase(), windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) } : { key: k, code: k, windowsVirtualKeyCode: ({ Enter: 13, Escape: 27, ArrowDown: 40, F1: 112 } as Record<string, number>)[k] }; await main.send("Input.dispatchKeyEvent", { type: "keyDown", modifiers: mods, ...c, ...(text ? { text } : {}) }); await main.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: mods, ...c }); };
  const shot = async (name: string) => { if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, name + ".png"), Buffer.from((await main.send("Page.captureScreenshot")).result.data, "base64")); };
  ok(await until(() => main.ev(`!!document.querySelector('.activitybar [aria-label^="Doroko"]') && !!document.querySelector('.monaco-editor .view-line')`), 40_000), "it has its place in the side bar");
  await main.ev(`document.querySelector('.activitybar [aria-label^="Doroko"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); document.querySelector('.activitybar [aria-label^="Doroko"]').click()`);

  // the page is a frame in a frame of the webview
  const view = await attach((t) => t.url.startsWith("vscode-webview://"));
  let at = 0;
  const page = async () => { for (const id of view.frames.keys()) if (await view.ev("!!document.getElementById('app')", id)) return at = id; return 0; };
  ok(await until(page), "and opens there");
  await view.ev("window.odd = []; addEventListener('message', (e) => { if (!['status', 'answer', 'insert', 'open', 'new', 'list', 'assist', 'assisted', 'detail'].includes(e.data?.t)) odd.push(JSON.stringify(e.data).slice(0, 120)); })", at);
  const text = () => view.ev("document.body.innerText", at) as Promise<string>, has = (s: string, ms?: number) => until(async () => (await text())?.includes(s), ms);
  const press = async (label: string) => { if (!await until(() => view.ev(`(() => { const b = [...document.querySelectorAll('button')].find((b) => !b.disabled && (b.textContent.trim() || b.ariaLabel) === ${JSON.stringify(label)}); b?.click(); return !!b; })()`, at))) throw new Error(`no button "${label}" in: ${await text()}`); };
  const type = (v: string) => view.ev(`(() => { const t = document.querySelector('textarea'); t.value = ${JSON.stringify(v)}; t.dispatchEvent(new Event('input', { bubbles: true })); })()`, at);
  ok(await has("doroko vscode"), "it says how to set it up", await text());
  await press("Connect");
  const w = await until(() => ed.state()?.waiting[0]) as { pk: string; code: string; name: string } | null;
  ok(w && await has(w.code), "it shows the code the daemon has", [w, await text()]); await shot("vscode-code");
  ed.approve(w!.pk, "in the check");
  ok(await has("New chat"), "approved, it connects", await text());

  await press("New chat"); ok(await has("with full access to it"), "a new chat is about the open folder", await text());
  await type("Look at src/area.ts"); setAgents({ enabled: false }); await Bun.sleep(600);
  await view.ev("document.querySelector('button[aria-label=Send]:not(:disabled)')?.click()", at); // not there when the page has seen it already
  ok(await has("agents on", 5000), "with agents off it says so", await text()); await Bun.sleep(1500); ok((await text()).includes("agents on"), "and stays", await text());
  setAgents({ enabled: true });
  ok(await until(() => view.ev("document.querySelector('textarea')?.value === 'Look at src/area.ts'", at), 8000), "turned on, the message is still there", await text()); await Bun.sleep(600); await press("Send");
  ok(await has("Looking at the files", 30_000), "an agent answers", await text());
  ok(await until(async () => !(await text()).includes("working…"), 20_000), "and ends", await text()); await shot("vscode-chat");

  await type("BRIDGE please"); await press("Send");
  ok(await has("Pick a color", 30_000), "it asks something", await text());
  ok(await until(() => main.ev(`/needs? you/.test(document.querySelector('.statusbar').textContent)`), 10_000), "which the status bar says"); await shot("vscode-question");
  await press("blue"); ok(await has("You: blue") && await until(async () => !/working…|needs your answer/.test(await text())), "and gets the answer", await text());
  ok(await until(() => main.ev(`!/needs? you/.test(document.querySelector('.statusbar').textContent)`), 10_000), "which the status bar says no longer", await main.ev("document.querySelector('.statusbar').textContent"));
  await type("See `src/area.ts:2`"); await press("Send");
  ok(await until(() => view.ev("(() => { const b = [...document.querySelectorAll('button.ref')].at(-1); b?.click(); return !!b; })()", at)) && await until(() => main.ev(`/Ln 2,/.test(document.querySelector('.statusbar').textContent)`)), "a file opens at its line");

  // a selection
  await main.ev(`document.querySelector('.monaco-editor .view-lines').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
  const box = await main.ev(`(() => { const r = [...document.querySelectorAll('.monaco-editor .view-line')].find((l) => l.textContent.includes('export')).getBoundingClientRect(); return [r.x + 30, r.y + r.height / 2]; })()`) as [number, number];
  for (const t of ["mousePressed", "mouseReleased"]) await main.send("Input.dispatchMouseEvent", { type: t, x: box[0], y: box[1], button: "left", clickCount: 1 });
  await key("a", process.platform === "darwin" ? 4 : 2); await key("d", process.platform === "darwin" ? 5 : 3);
  ok(await until(() => view.ev("document.querySelector('textarea')?.value.startsWith('src/area.ts:1-5\\n```typescript\\nexport function area')", at)), "a selection goes into the message, with its file and lines", await view.ev("document.querySelector('textarea')?.value", at));
  await shot("vscode-selection"); await type("");

  // a suggestion at the cursor
  const ctrl = process.platform === "darwin" ? 4 : 2, line = (n: number) => main.ev(`document.querySelectorAll('.monaco-editor .view-line')[${n}]?.textContent`) as Promise<string>;
  const editor = async () => { for (const t of ["mousePressed", "mouseReleased"]) await main.send("Input.dispatchMouseEvent", { type: t, x: box[0], y: box[1], button: "left", clickCount: 1 }); await Bun.sleep(400); };
  const named = async (k: string, code: number, mods = 0) => { for (const t of ["rawKeyDown", "keyUp"]) await main.send("Input.dispatchKeyEvent", { type: t, key: k, code: k === " " ? "Space" : k, windowsVirtualKeyCode: code, modifiers: mods }); };
  const ghost = () => main.ev(`[...document.querySelectorAll('.ghost-text-decoration, .ghost-text, [class*=ghost-text]')].map((x) => x.textContent).join('')`) as Promise<string>;
  await editor(); await named("End", 35, ctrl); await main.send("Input.insertText", { text: "const around = " }); await Bun.sleep(1200);
  ok(!/width \+ height/.test(await ghost()), "on the shortcut only, typing asks for nothing", await ghost());
  await named(" ", 32, 3);
  ok(await until(async () => /width.+height/.test(await ghost())), "on the shortcut, it is shown at the cursor", await ghost()); await shot("vscode-ghost");
  await named("Tab", 9);
  ok(await until(async () => main.ev("[...document.querySelectorAll('.monaco-editor .view-line')].some((l) => /const around = 2 \\* \\(width \\+ height\\);/.test(l.textContent.replaceAll('\\u00a0', ' ')))")), "Tab takes it");
  await main.ev(`document.querySelector('.statusbar [id*="doroko.suggestions"] a')?.click()`);
  ok(await until(() => main.ev(`/While I type/.test(document.querySelector('.quick-input-widget')?.textContent ?? '')`), 5000), "the status bar opens the controls");
  await main.send("Input.insertText", { text: "While I type" }); await Bun.sleep(300); await named("Enter", 13);
  const count = async () => Number(await view.ev("document.querySelectorAll('.sent').length", at));
  await main.ev(`[...document.querySelectorAll('[aria-label^="Suggestions: Settings"]')][0]?.click()`);
  ok(await has("Behind the scenes".toUpperCase()) || await has("Behind the scenes"), "the side bar has the settings and what was asked", await text());
  await editor(); await named("End", 35, ctrl); await Bun.sleep(200); await main.send("Input.insertText", { text: "\nconst again = " }); await Bun.sleep(700);
  const asked = await count(); let flicker = 0, shown = false;
  for (const c of "2 * (wid") { await main.send("Input.dispatchKeyEvent", { type: "keyDown", key: c, text: c, unmodifiedText: c }); await main.send("Input.dispatchKeyEvent", { type: "keyUp", key: c }); await Bun.sleep(220); const g = /height/.test(await ghost()); if (shown && !g) flicker++; shown ||= g; }
  ok(await until(async () => /th.+height/.test(await ghost())), "while typing, it comes by itself and fits what was typed meanwhile", await ghost()); await shot("vscode-typing");
  ok(!flicker, "without going away in between", flicker); ok(asked === 2 && await count() === 2, "and was asked for once", [asked, await count()]);
  await named("Tab", 9); await Bun.sleep(300);
  ok(await main.ev("[...document.querySelectorAll('.monaco-editor .view-line')].some((l) => l.textContent.replaceAll('\\u00a0', ' ') === 'const again = 2 * (width + height);')"), "Tab takes it, with the bracket the editor closed", await main.ev("document.querySelector('.view-lines').innerText"));

  // a name is changed: what follows from it in other lines
  const plain = () => main.ev("[...document.querySelectorAll('.monaco-editor .view-line')].sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top)).map((l) => l.textContent.replaceAll('\\u00a0', ' ')).join('\\n')") as Promise<string>;
  await editor(); await named("Home", 36); for (let i = 0; i < 26; i++) await named("ArrowRight", 39); for (let i = 0; i < 2; i++) await named("Backspace", 8); await main.send("Input.insertText", { text: "e" });
  const marks = () => main.ev("[...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } }).some((r) => /wide/.test(r.cssText) && /::after/.test(r.selectorText ?? ''))");
  ok(await until(marks), "a changed name brings changes in other lines", await plain()); await Bun.sleep(400); await shot("vscode-edit");
  await named("Tab", 9); ok(await until(async () => (await plain()).includes("  return wide * height;")), "Tab takes the first", await plain()); await Bun.sleep(500); await shot("vscode-edit-lines");
  await named("Tab", 9); ok(await until(async () => (await plain()).includes("const size = area(3, 4);\nif (size > 0) console.log(size);")), "and the next, of several lines", await plain());
  await named("Tab", 9); await Bun.sleep(200); ok(/console\.log\(size\); +$/m.test(await plain()), "then Tab is Tab again", await plain());
  await Bun.sleep(2000); ok(await count() === 3, "and nothing more is asked for after that", await count());
  ok(await has("area.ts:1 · 2 changes elsewhere"), "the list says what it was", await text()); await shot("vscode-suggestions");
  await view.ev("(() => { const d = document.querySelector('.sent .row'); d.click(); })()", at);
  ok(await has("The exact text that was sent"), "and exactly what was sent", await text());
  ok(await view.ev("document.querySelector('.sent details pre').textContent.includes('- export function area(width') && document.querySelector('.sent details pre').textContent.includes('+ export function area(wide')", at), "with what was changed before", await view.ev("document.querySelector('.sent details pre').textContent.slice(-1500)", at));
  await view.ev("document.querySelector('.sent').scrollIntoView()", at); await Bun.sleep(300); await shot("vscode-sent");

  // a commit message
  await named("s", 83, ctrl); await Bun.sleep(500);
  await main.ev(`document.querySelector('.activitybar [aria-label^="Source Control"]').click()`);
  const button = `document.querySelector('.scm-view [aria-label^="Write a Commit Message"], .pane-header [aria-label^="Write a Commit Message"], [aria-label^="Write a Commit Message"]')`;
  ok(await until(() => main.ev(`!!${button}`)), "Source Control has the button"); await main.ev(`${button}?.click()`);
  ok(await until(() => main.ev(`/feat: src\\/area.ts/.test(document.querySelector('.scm-view')?.textContent.replaceAll('\\u00a0', ' ') ?? '')`)), "and the message is in its box", await main.ev("document.querySelector('.scm-view')?.textContent")); await shot("vscode-commit");
  ok(!await main.ev(`/Co-Authored/.test(document.querySelector('.scm-view')?.textContent ?? '')`), "without a co-author");
  await main.ev(`document.querySelector('.activitybar [aria-label^="Doroko"]').click()`); await Bun.sleep(800);
  await view.ev("document.querySelector('[aria-label^=All]')?.click()", at); await Bun.sleep(600); await shot("vscode-list");

  if (process.env.SHOTS) console.log("other messages:", await view.ev("JSON.stringify(window.odd)", at));
  const pk = ed.view().trusted[0]!.pk; ed.remove(pk);
  ok(await has("Approve this editor", 10_000), "removed, it has to be approved again", await text());
  ok(!main.errors.some((e) => /doroko/i.test(e)) && !view.errors.length, "no errors", [main.errors.filter((e) => /doroko/i.test(e)), view.errors]);
  const log = readFileSync(join(configDir(), "daemon.log"), "utf8"); ok(!/Look at src\/area|const around/.test(log), "what was written is in no log");
} catch (e) { ok(false, "the check ran through", e instanceof Error ? e.stack : String(e)); }
finally {
  if (win && app) Bun.spawnSync(["taskkill", "/PID", String(app.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" }); else app?.kill(); // its helpers too
  daemon.kill(); await Promise.allSettled([app?.exited, daemon.exited]); await Bun.sleep(1500);
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { console.log("left behind:", tmp); }
}
console.log(`${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
