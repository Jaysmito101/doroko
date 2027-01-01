import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { ThreadPoll } from "../shared/agentchat.ts";
import { isLength, type AssistAgent, type Assisted, type Length, type Piece } from "../shared/assist.ts";
import type { Client } from "./client.ts";
import { Edits, goodSpot, pauseAfter, related, rest, words, type Ghost } from "./context.ts";
import { inside, same } from "./places.ts";

/** One request, for the list in the side bar. Kept in memory only, until the window closes. */
export type Entry = {
  n: number; at: number; kind: "code" | "commit"; where: string; by: "you" | "itself"; agent: string;
  state: "asking" | "offered" | "used" | "nothing" | "stopped" | "failed"; error?: string; model?: string; ms?: number; first?: number;
  usage?: Assisted["usage"]; pieces?: Assisted["pieces"]; left?: string[]; text?: string;
};
export type Detail = { n: number; system: string; prompt: string; raw: string };
export const KEYS = ["suggestions.mode", "suggestions.agent", "suggestions.model", "suggestions.effort", "suggestions.length", "suggestions.delay", "suggestions.languagesOff", "suggestions.contextEdits", "suggestions.contextFiles",
  "suggestions.contextProblems", "suggestions.contextChat", "suggestions.dailyLimit", "suggestions.pauseAt", "commit.agent", "commit.model", "commit.effort", "commit.history", "commit.rules"] as const;
export type Key = (typeof KEYS)[number];
export type AssistView = { settings: Record<Key, any>; agents: AssistAgent[]; entries: Entry[]; today: number; /** Why it does not suggest by itself now. */ paused?: string; lang?: string };

type Repo = { rootUri: vscode.Uri; inputBox: { value: string }; ui?: { selected: boolean } };
const BEFORE = 6000, AFTER = 2000, TODAY = "doroko.today";

export function suggestions(ctx: vscode.ExtensionContext, client: Client, changed: () => void, open: () => void) {
  const conf = <T,>(k: Key) => vscode.workspace.getConfiguration("doroko").get<T>(k)!;
  const bar = vscode.window.createStatusBarItem("doroko.suggestions", vscode.StatusBarAlignment.Right, 90); bar.name = "Doroko suggestions"; bar.command = "doroko.suggestions.menu";
  const entries: Entry[] = [], details = new Map<number, Detail>(), edits = new Edits(); let n = 0, working = 0, agents: AssistAgent[] = [], failures = 0, until = 0, lastError = "";
  const ready = () => client.status.s === "ready", day = () => new Date().toDateString();
  const today = () => { const t = ctx.globalState.get<{ day: string; n: number }>(TODAY); return t?.day === day() ? t.n : 0; };
  const chosen = (kind: "suggestions" | "commit") => {
    const own = kind === "commit" ? conf<string>("commit.agent") : "", from = own ? "commit" : "suggestions", agent = (own || conf<string>("suggestions.agent")) || agents[0]?.id;
    if (!agent) return null;
    const a = agents.find((x) => x.id === agent), model = (kind === "commit" && conf<string>("commit.model")) || conf<string>(`${from}.model`) || a?.quick, effort = (kind === "commit" && conf<string>("commit.effort")) || conf<string>(`${from}.effort`);
    return { agent, name: a?.name ?? agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  };
  const paused = (): string | undefined => {
    const limit = conf<number>("suggestions.dailyLimit"), used = agents.find((a) => a.id === chosen("suggestions")?.agent)?.plan, at = conf<number>("suggestions.pauseAt");
    return limit > 0 && today() >= limit ? `today's limit of ${limit} is reached` : used !== undefined && at < 100 && used >= at ? `${used}% of the plan is used` : Date.now() < until ? `it failed: ${lastError}` : undefined;
  };
  const tell = () => {
    const mode = conf<string>("suggestions.mode"), c = chosen("suggestions"), why = mode === "automatic" ? paused() : undefined;
    bar.text = working ? "$(loading~spin) Suggest" : mode === "off" ? "$(circle-slash) Suggest" : why ? "$(debug-pause) Suggest" : mode === "automatic" ? "$(sparkle) Suggest" : "$(keyboard) Suggest";
    bar.tooltip = `Doroko suggestions: ${mode === "off" ? "off" : mode === "automatic" ? "while you type" : "on the shortcut"}${c ? `\n${c.name}${c.model ? `, ${c.model}` : ""}` : ""}${why ? `\nPaused: ${why}` : ""}`;
    if (ready()) bar.show(); else bar.hide();
    changed();
  };
  const look = async () => { if (ready()) try { agents = await client.call<AssistAgent[]>("assist.agents"); } catch { /* an older Doroko, or later */ } tell(); };
  const timer = setInterval(() => void look(), 5 * 60_000);

  const keep = (e: Omit<Entry, "n" | "at" | "state">): Entry => { const x: Entry = { ...e, n: ++n, at: Date.now(), state: "asking" }; entries.unshift(x); for (const old of entries.splice(30)) details.delete(old.n); return x; };
  /** Asks, writes down what happened, and can be stopped. */
  async function ask(method: "assist.complete" | "assist.commit", e: Entry, p: Record<string, unknown>, token: vscode.CancellationToken): Promise<Assisted | null> {
    const id = randomBytes(8).toString("hex"), stop = token.onCancellationRequested(() => void client.call("assist.cancel", { id }).catch(() => {}));
    working++; tell();
    try {
      const r = await client.call<Assisted>(method, { ...p, id }, 125_000);
      Object.assign(e, { state: token.isCancellationRequested ? "stopped" : r.text ? "offered" : "nothing", model: r.model, ms: r.ms, first: r.first, usage: r.usage, pieces: r.pieces, left: r.left, text: r.text.slice(0, 2000) } satisfies Partial<Entry>);
      details.set(e.n, { n: e.n, system: r.system, prompt: r.prompt, raw: r.raw });
      const a = agents.find((x) => x.id === r.agent); if (a && r.plan !== undefined) a.plan = r.plan;
      failures = 0; until = 0;
      return token.isCancellationRequested ? null : r;
    } catch (x) {
      const why = (x as Error).message;
      if (token.isCancellationRequested) { e.state = "stopped"; return null; }
      e.state = "failed"; e.error = why;
      throw x;
    } finally { working--; stop.dispose(); tell(); }
  }

  // ---------- what it sees beside the file ----------
  let chat: { id?: string; at: number; text: string; root: string } = { at: 0, text: "", root: "" };
  const readChat = async () => {
    const id = chat.id; if (!id || Date.now() - chat.at < 15_000) return;
    chat.at = Date.now();
    try {
      const [p, spaces] = await Promise.all([client.call<ThreadPoll>("chat.thread", { thread: id, rev: 0 }), client.call<{ id: string; path: string }[]>("ws.list")]), last = p.turns.filter((t) => t.prompt).at(-1);
      if (chat.id !== id) return;
      const said = last?.blocks.flatMap((b) => b.k === "text" ? [b.text] : []).join("\n").slice(-1500) ?? "";
      chat.root = spaces.find((w) => w.id === p.thread.ws)?.path ?? "";
      chat.text = last ? `${p.thread.title}\nThe person: ${last.prompt.slice(0, 1000)}${said ? `\nThe agent: ${said}` : ""}` : "";
    } catch { /* without it then */ }
  };
  const placeOf = (doc: vscode.TextDocument) => { const f = doc.uri.scheme === "file" ? vscode.workspace.getWorkspaceFolder(doc.uri) : undefined, path = f && inside(f.uri.fsPath, doc.uri.fsPath); return path ? { root: f.uri.fsPath, path } : null; };
  async function around(doc: vscode.TextDocument, pos: vscode.Position, root: string, before: string, after: string): Promise<Piece[]> {
    const more: Piece[] = [], from = pos.line - before.split("\n").length + 1, to = pos.line + after.split("\n").length - 1;
    const docs = new Map<string, { doc: vscode.TextDocument; path: string }>();
    const tabs = new Set(vscode.window.tabGroups.all.flatMap((g) => g.tabs).flatMap((t) => t.input instanceof vscode.TabInputText ? [t.input.uri.toString()] : []));
    for (const d of vscode.workspace.textDocuments) { const p = placeOf(d); if (p && p.root === root && tabs.has(d.uri.toString())) docs.set(d.uri.toString(), { doc: d, path: p.path }); }
    if (conf("suggestions.contextChat")) { const wait = readChat(); if (!chat.text) await Promise.race([wait, new Promise((r) => setTimeout(r, 250))]); if (chat.id && chat.text && same(chat.root || "/", root)) more.push({ what: "The chat about this", text: chat.text }); }
    if (conf("suggestions.contextFiles")) {
      const near = words(before.slice(-1500) + after.slice(0, 500)), found = [...docs.values()].filter((d) => d.doc !== doc && d.doc.lineCount < 20_000).flatMap((d) => { const r = related(d.doc.getText(), near); return r ? [{ ...r, path: d.path }] : []; });
      for (const r of found.sort((a, b) => b.score - a.score).slice(0, 3)) more.push({ what: `Open file, from line ${r.from}`, path: r.path, text: r.text.slice(0, 1800) });
    }
    if (conf("suggestions.contextEdits")) for (const e of edits.recent({ file: doc.uri.toString(), from, to }, 4)) {
      const d = docs.get(e.file); if (!d || e.line >= d.doc.lineCount) continue;
      more.push({ what: "Changed a moment ago", path: d.path, text: d.doc.getText(new vscode.Range(Math.max(0, e.line - 3), 0, e.line + 4, 0)).slice(0, 600) });
    }
    if (conf("suggestions.contextProblems")) {
      const bad = vscode.languages.getDiagnostics(doc.uri).filter((x) => x.severity <= vscode.DiagnosticSeverity.Warning && Math.abs(x.range.start.line - pos.line) <= 12).slice(0, 5);
      if (bad.length) more.push({ what: "Problems near the cursor", text: bad.map((x) => `line ${x.range.start.line + 1}: ${x.message.slice(0, 200)}`).join("\n") });
    }
    return more;
  }

  // ---------- at the cursor ----------
  let ghost: Ghost | undefined, none = "";
  const item = (text: string, pos: vscode.Position, id: number) => [new vscode.InlineCompletionItem(text, new vscode.Range(pos, pos), { command: "doroko.suggested", title: "", arguments: [id] })];
  const provider: vscode.InlineCompletionItemProvider = {
    async provideInlineCompletionItems(doc, pos, c, token) {
      const mode = conf<string>("suggestions.mode"), you = c.triggerKind === vscode.InlineCompletionTriggerKind.Invoke, at = ready() && mode !== "off" ? placeOf(doc) : null;
      if (!at) return null;
      const all = doc.getText().replaceAll("\r\n", "\n"), offset = doc.getText(new vscode.Range(new vscode.Position(0, 0), pos)).replaceAll("\r\n", "\n").length, before = all.slice(0, offset), after = all.slice(offset), uri = doc.uri.toString();
      const left = rest(ghost, uri, before, after);
      if (left) return item(left, pos, ghost!.n); // typed along with it
      if (left === "" && !you) return null;
      const who = chosen("suggestions"), here = `${uri}\n${offset}\n${all}`;
      if (!who) return null;
      if (!you) {
        if (mode !== "automatic" || none === here || c.selectedCompletionInfo || conf<string[]>("suggestions.languagesOff").includes(doc.languageId) || !goodSpot(before, after) || paused()) return null;
        await new Promise((r) => setTimeout(r, Math.min(5000, Math.max(200, conf<number>("suggestions.delay") || 500))));
        if (token.isCancellationRequested) return null;
        void ctx.globalState.update(TODAY, { day: day(), n: today() + 1 });
      }
      const b = before.slice(-BEFORE), a = after.slice(0, AFTER), more = await around(doc, pos, at.root, b, a), length = conf<Length>("suggestions.length");
      if (token.isCancellationRequested) return null;
      const e = keep({ kind: "code", where: `${at.path}:${pos.line + 1}`, by: you ? "you" : "itself", agent: who.name, ...(who.model ? { model: who.model } : {}) });
      try {
        const r = await ask("assist.complete", e, { root: at.root, path: at.path, lang: doc.languageId, before: b, after: a, more, length: isLength(length) ? length : "block", agent: who.agent, model: who.model, effort: who.effort }, token);
        if (!r) return null;
        if (!r.text) { none = here; if (you) vscode.window.setStatusBarMessage("Doroko: no suggestion here", 4000); return null; }
        ghost = { uri, before, after, text: r.text, n: e.n };
        return item(r.text, pos, e.n);
      } catch (x) {
        const why = (x as Error).message;
        if (you) void vscode.window.showWarningMessage(`Doroko could not suggest anything: ${why}`);
        else if (/never sent|not sent/.test(why)) none = here; // this file only
        else { lastError = why; until = Date.now() + pauseAfter(++failures); tell(); }
        return null;
      }
    },
  };

  // ---------- commit messages ----------
  let writing: vscode.CancellationTokenSource | undefined;
  async function commit(sc?: { rootUri?: vscode.Uri }) {
    if (writing) return writing.cancel(); // pressed again
    if (!ready()) return void vscode.window.showInformationMessage("Connect to Doroko first, in the side bar.");
    const git = vscode.extensions.getExtension<{ getAPI(v: 1): { repositories: Repo[] } }>("vscode.git"), repos = git ? (await git.activate()).getAPI(1).repositories : [], active = vscode.window.activeTextEditor?.document.uri.fsPath;
    const repo = sc?.rootUri ? repos.find((r) => same(r.rootUri.fsPath, sc.rootUri!.fsPath)) : repos.find((r) => r.ui?.selected) ?? repos.find((r) => active && inside(r.rootUri.fsPath, active)) ?? repos[0], who = chosen("commit");
    if (!repo) return void vscode.window.showInformationMessage("There is no Git repository open.");
    if (!who) return void vscode.window.showInformationMessage("No agent that could write it is installed.");
    const draft = repo.inputBox.value, e = keep({ kind: "commit", where: vscode.workspace.asRelativePath(repo.rootUri) || "commit", by: "you", agent: who.name, ...(who.model ? { model: who.model } : {}) });
    writing = new vscode.CancellationTokenSource();
    try {
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Doroko writes a commit message", cancellable: true }, (_, stop) => {
        stop.onCancellationRequested(() => writing?.cancel());
        return ask("assist.commit", e, { root: repo.rootUri.fsPath, history: conf<number>("commit.history"), rules: conf<string>("commit.rules").slice(0, 2000), draft: draft.slice(0, 4000), agent: who.agent, model: who.model, effort: who.effort }, writing!.token);
      });
      if (!r) return;
      if (repo.inputBox.value !== draft && await vscode.window.showInformationMessage("You changed the message meanwhile.", "Use the new one") !== "Use the new one") return;
      repo.inputBox.value = r.text; e.state = "used"; tell();
    } catch (x) { void vscode.window.showWarningMessage(`Doroko could not write a message: ${(x as Error).message}`); }
    finally { writing?.dispose(); writing = undefined; }
  }

  // ---------- controls ----------
  const set = async (k: Key, v: unknown) => { if (KEYS.includes(k)) await vscode.workspace.getConfiguration("doroko").update(k, v, vscode.ConfigurationTarget.Global); };
  const lang = () => vscode.window.activeTextEditor?.document.languageId;
  const menu = async () => {
    const mode = conf<string>("suggestions.mode"), l = lang(), off = conf<string[]>("suggestions.languagesOff"), on = (m: string) => mode === m ? "$(check) " : "$(blank) ", why = paused();
    const pick = await vscode.window.showQuickPick<vscode.QuickPickItem & { run: () => unknown }>([
      { label: on("automatic") + "While I type", description: why && mode === "automatic" ? `paused: ${why}` : "after a pause, and on the shortcut", run: () => { until = 0; failures = 0; return set("suggestions.mode", "automatic"); } },
      { label: on("shortcut") + "Only on the shortcut", description: "Ctrl+Alt+Space", run: () => set("suggestions.mode", "shortcut") },
      { label: on("off") + "Off", run: () => set("suggestions.mode", "off") },
      { label: "", kind: vscode.QuickPickItemKind.Separator, run: () => {} },
      ...(l && mode === "automatic" ? [{ label: off.includes(l) ? `While I type: turn on for ${l}` : `While I type: turn off for ${l}`, run: () => set("suggestions.languagesOff", off.includes(l) ? off.filter((x) => x !== l) : [...off, l]) }] : []),
      { label: "Model, context, and what was sent…", run: open },
    ], { title: "Doroko suggestions" });
    await pick?.run();
  };
  const suggest = async () => {
    if (!ready()) return void vscode.window.showInformationMessage("Connect to Doroko first, in the side bar.");
    const ed = vscode.window.activeTextEditor; if (!ed) return;
    if (conf<string>("suggestions.mode") === "off") return void vscode.window.showInformationMessage("Doroko suggestions are off.", "Turn on").then((x) => x && set("suggestions.mode", "shortcut"));
    if (!vscode.workspace.getConfiguration("editor", ed.document).get("inlineSuggest.enabled", true)) return void vscode.window.showInformationMessage("This editor does not show suggestions: “editor.inlineSuggest.enabled” is off.");
    if (!placeOf(ed.document)) return void vscode.window.showInformationMessage("Doroko only suggests in files of the open folder.");
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  };
  for (const [id, run] of Object.entries({ "doroko.suggest": suggest, "doroko.commit": commit, "doroko.suggestions.menu": menu, "doroko.suggestions": open,
    "doroko.suggested": (id: number) => { const e = entries.find((x) => x.n === id); if (e) e.state = "used"; ghost = undefined; tell(); } })) ctx.subscriptions.push(vscode.commands.registerCommand(id, run as (...a: any[]) => unknown));
  ctx.subscriptions.push(bar, { dispose: () => { clearInterval(timer); writing?.cancel(); } },
    vscode.languages.registerInlineCompletionItemProvider({ scheme: "file" }, provider),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("doroko")) { ghost = undefined; none = ""; tell(); } }),
    vscode.window.onDidChangeActiveTextEditor(() => changed()),
    vscode.workspace.onDidChangeTextDocument((e) => { const c = e.contentChanges.at(-1); if (c && c.text.length < 2000 && c.rangeLength < 2000 && vscode.window.visibleTextEditors.some((x) => x.document === e.document) && placeOf(e.document)) edits.note(e.document.uri.toString(), c.range.start.line); }));
  return {
    look, set,
    view: (): AssistView => { const why = paused(), l = lang(); return { settings: Object.fromEntries(KEYS.map((k) => [k, conf(k)])) as Record<Key, unknown>, agents, entries, today: today(), ...(why ? { paused: why } : {}), ...(l ? { lang: l } : {}) }; },
    detail: (id: number) => details.get(id),
    clear: () => { entries.length = 0; details.clear(); tell(); },
    chat: (id?: string) => { if (id !== chat.id) chat = { ...(id ? { id } : {}), at: 0, text: "", root: "" }; },
  };
}
