import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { EDITOR_METHODS } from "../shared/editor.ts";
import { Client, dorokoDir, newKey, type Key, type Status } from "./client.ts";
import { fileIn, inside, quote, same } from "./places.ts";
import { suggestions, type AssistView, type Detail, type Key as Setting } from "./suggest.ts";

/** Between this program and the page in the side bar (main.tsx). The page is ours, and still gets only what is listed here. */
export type ToPage =
  | { t: "status"; status: Status; folder?: { name: string; path: string }; update?: string }
  | { t: "answer"; id: number; ok: boolean; r?: unknown; e?: string }
  | { t: "insert"; text: string } | { t: "open"; thread: string } | { t: "new" } | { t: "list" }
  | { t: "assist" } | { t: "assisted"; view: AssistView } | { t: "detail"; d: Detail };
export type FromPage =
  | { t: "hi" } | { t: "call"; id: number; m: string; p: Record<string, unknown> } | { t: "file"; root: string; ref: string }
  | { t: "web"; hash: string } | { t: "connect" } | { t: "forget" } | { t: "setup" } | { t: "reload" } | { t: "add" }
  | { t: "at"; thread?: string; assist?: boolean } | { t: "set"; key: Setting; value: unknown } | { t: "detail"; n: number; open?: boolean } | { t: "clear" } | { t: "goto"; n: number };

const KEY = "doroko.key", KNOWN = "doroko.device";

export function activate(ctx: vscode.ExtensionContext) {
  const own = String(ctx.extension.packageJSON.version), status = vscode.window.createStatusBarItem("doroko.status", vscode.StatusBarAlignment.Left, 10);
  status.name = "Doroko"; status.command = "doroko.chat.focus";
  let view: vscode.WebviewView | undefined, heard = false, looking = false, held: ToPage[] = [];
  const post = (m: ToPage) => { if (view && heard) void view.webview.postMessage(m); else if (m.t !== "status" && m.t !== "answer" && m.t !== "assisted") held.push(m); };
  const show = async (m: ToPage) => { post(m); await vscode.commands.executeCommand("doroko.chat.focus"); };
  const folder = () => { const active = vscode.window.activeTextEditor?.document.uri, f = (active && vscode.workspace.getWorkspaceFolder(active)) ?? vscode.workspace.workspaceFolders?.[0]; return f?.uri.scheme === "file" ? { name: f.name, path: f.uri.fsPath } : undefined; };

  // ---------- the connection ----------
  let making: Promise<Key> | undefined;
  const key = () => making ??= (async () => {
    try { const k = JSON.parse(await ctx.secrets.get(KEY) ?? ""); if (typeof k.x === "string" && typeof k.d === "string") return k as Key; } catch { /* none yet */ }
    const k = newKey(); await ctx.secrets.store(KEY, JSON.stringify(k)); return k;
  })();
  const client = new Client({
    dir: dorokoDir(), name: `${vscode.env.appName}${vscode.env.remoteName ? ` (${vscode.env.remoteName})` : ""}`, key,
    known: () => ctx.globalState.get<string>(KNOWN), learn: (pk) => { if (ctx.globalState.get(KNOWN) !== pk) void ctx.globalState.update(KNOWN, pk); },
    changed: () => { tell(); void look(); void assist.look(); },
  });
  const assist = suggestions(ctx, client, () => { if (looking) post({ t: "assisted", view: assist.view() }); }, () => void show({ t: "assist" }));
  const tell = () => {
    const s = client.status;
    post({ t: "status", status: s, folder: folder(), ...(s.s === "ready" && s.version !== own ? { update: s.version } : {}) });
    if (s.s !== "ready") { status.text = "$(comment-discussion) Doroko"; status.tooltip = s.s === "wait" ? "Doroko: waiting for your approval" : "Doroko: not connected"; status.backgroundColor = undefined; }
    status.show();
  };
  const forget = async () => { client.stop(); making = undefined; await ctx.secrets.delete(KEY); await ctx.globalState.update(KNOWN, undefined); };

  // ---------- who works, and who needs an answer ----------
  let needy: Set<string> | undefined;
  const look = async () => {
    if (client.status.s !== "ready") { needy = undefined; return; }
    let all: ThreadSummary[];
    try { all = await client.call<ThreadSummary[]>("chat.threads"); } catch { return; }
    const working = all.filter((t) => t.running && !t.waiting).length, asks = all.filter((t) => t.waiting);
    status.text = asks.length ? `$(bell-dot) Doroko: ${asks.length} need${asks.length === 1 ? "s" : ""} you` : working ? `$(sync~spin) Doroko: ${working} working` : "$(comment-discussion) Doroko";
    status.tooltip = asks.length ? asks.slice(0, 5).map((t) => t.title).join("\n") : "Open your Doroko chats";
    status.backgroundColor = asks.length ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    const fresh = needy ? asks.filter((t) => !needy!.has(t.id)) : []; // what was already so when it connected is in the status bar
    needy = new Set(asks.map((t) => t.id));
    if (!vscode.workspace.getConfiguration("doroko").get("notifications", true) || (view?.visible && vscode.window.state.focused)) return;
    for (const t of fresh.slice(0, 2)) void vscode.window.showInformationMessage(`“${t.title}” needs your answer.`, "Open").then((x) => { if (x) void show({ t: "open", thread: t.id }); });
  };
  const timer = setInterval(() => void look(), 4000);

  // ---------- the page ----------
  const openFile = async (root: string, ref: string) => {
    const spaces = await client.call<{ path: string }[]>("ws.list"), at = spaces.some((w) => w.path === root) ? fileIn(root, ref) : null; // only in a workspace of Doroko's
    if (!at) return;
    const uri = vscode.Uri.file(at.file), line = Math.max(0, (at.line ?? 1) - 1);
    try { await vscode.workspace.fs.stat(uri); await vscode.window.showTextDocument(uri, { preview: true, ...(at.line ? { selection: new vscode.Range(line, 0, line, 0) } : {}) }); }
    catch { void vscode.window.showWarningMessage(`${ref} is not there, or cannot be shown as text.`); }
  };
  const heardFrom = async (m: FromPage) => {
    switch (m?.t) {
      case "hi": heard = true; tell(); for (const x of held.splice(0)) post(x); return;
      case "call": {
        if (!EDITOR_METHODS.has(m.m)) return post({ t: "answer", id: m.id, ok: false, e: "not available in the editor" });
        try { post({ t: "answer", id: m.id, ok: true, r: await client.call(m.m, m.p) }); } catch (e) { post({ t: "answer", id: m.id, ok: false, e: (e as Error).message }); }
        return;
      }
      case "file": return openFile(String(m.root), String(m.ref));
      case "web": { const s = client.status; if (s.s === "ready" && s.app && /^#\/[\w/-]*$/.test(m.hash)) await vscode.env.openExternal(vscode.Uri.parse(s.app + m.hash, true)); return; }
      case "connect": return client.start();
      case "forget": await forget(); return client.start();
      case "setup": { const t = vscode.window.createTerminal("Doroko"); t.show(); t.sendText("doroko vscode"); return; }
      case "reload": return void vscode.commands.executeCommand("workbench.action.reloadWindow");
      case "at": assist.chat(typeof m.thread === "string" ? m.thread : undefined); looking = m.assist === true; if (looking) { post({ t: "assisted", view: assist.view() }); void assist.look(); } return;
      case "set": return assist.set(m.key, m.value);
      case "clear": return assist.clear();
      case "goto": return assist.goto(Number(m.n));
      case "detail": {
        const d = assist.detail(Number(m.n)); if (!d) return;
        if (!m.open) return post({ t: "detail", d });
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: "markdown", content: `# The instructions\n\n${d.system}\n\n# What was sent\n\n${d.prompt}\n\n# The answer\n\n${d.raw}\n` }), { preview: true });
        return;
      }
      case "add": {
        const f = folder();
        if (!f || await vscode.window.showInformationMessage(`Add “${f.name}” to Doroko?`, { modal: true, detail: `Agents can then work in ${f.path}.` }, "Add") !== "Add") return;
        try { await client.call("ws.add", { path: f.path }); tell(); } catch (e) { void vscode.window.showErrorMessage(`Doroko could not add it: ${(e as Error).message}`); }
      }
    }
  };
  ctx.subscriptions.push(vscode.window.registerWebviewViewProvider("doroko.chat", {
    resolveWebviewView(v) {
      view = v; heard = false;
      const media = vscode.Uri.joinPath(ctx.extensionUri, "media"), at = (f: string) => v.webview.asWebviewUri(vscode.Uri.joinPath(media, f)), nonce = randomBytes(16).toString("base64");
      v.webview.options = { enableScripts: true, localResourceRoots: [media] };
      v.webview.html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${v.webview.cspSource}; img-src data:; base-uri 'none'; form-action 'none'">`
        + `<meta name="viewport" content="width=device-width"><link rel="stylesheet" href="${at("main.css")}"><title>Doroko</title></head><body><div id="app"></div><script nonce="${nonce}" src="${at("main.js")}"></script></body></html>`;
      v.webview.onDidReceiveMessage((m: FromPage) => void heardFrom(m).catch((e) => void vscode.window.showErrorMessage(`Doroko: ${(e as Error).message}`)));
      v.onDidDispose(() => { if (view === v) { view = undefined; heard = false; } });
    },
  }, { webviewOptions: { retainContextWhenHidden: true } }));

  // ---------- commands ----------
  const ask = async (uri?: vscode.Uri) => {
    const ed = vscode.window.activeTextEditor, file = uri ?? ed?.document.uri;
    if (!file || file.scheme !== "file") return void vscode.window.showInformationMessage("Open a file first, then ask about it.");
    const root = vscode.workspace.getWorkspaceFolder(file)?.uri.fsPath, path = (root && inside(root, file.fsPath)) || file.fsPath;
    const sel = ed && same(ed.document.uri.fsPath, file.fsPath) && !ed.selection.isEmpty ? ed.selection : undefined;
    const last = sel && sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : (sel?.end.line ?? 0) + 1;
    await show({ t: "insert", text: sel ? quote(path, ed!.document.languageId, ed!.document.getText(new vscode.Range(sel.start.line, 0, sel.end.line, sel.end.character)), sel.start.line + 1, last) : `${path}\n\n` });
  };
  for (const [id, run] of Object.entries({
    "doroko.ask": ask, "doroko.new": () => show({ t: "new" }), "doroko.chats": () => show({ t: "list" }),
    "doroko.reconnect": async () => { client.start(); await vscode.commands.executeCommand("doroko.chat.focus"); },
    "doroko.forget": async () => { await forget(); tell(); void vscode.window.showInformationMessage("This editor forgot its key. You can also remove it in Doroko."); },
  })) ctx.subscriptions.push(vscode.commands.registerCommand(id, run as (...a: any[]) => unknown));
  ctx.subscriptions.push(status, vscode.workspace.onDidChangeWorkspaceFolders(tell), { dispose: () => { clearInterval(timer); client.stop(); } });
  tell();
  // it connects by itself once approved; the first time the person presses Connect
  if (ctx.globalState.get(KNOWN)) client.start();
}
export function deactivate() {}
