import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { ThreadPoll } from "../shared/agentchat.ts";
import { MOST_LINES, type AssistAgent, type Assisted, type Change, type Piece } from "../shared/assist.ts";
import type { Client } from "./client.ts";
import { Edits, goodSpot, pauseAfter, related, rest, typedOn, words, type Ghost, type Place } from "./context.ts";
import { nextEdits } from "./edits.ts";
import { inside, same } from "./places.ts";

/** One request, for the list in the side bar. Kept in memory only, until the window closes. */
export type Entry = {
  n: number; at: number; kind: "code" | "commit"; where: string; by: "you" | "itself"; agent: string;
  state: "asking" | "offered" | "used" | "nothing" | "stopped" | "failed"; error?: string; model?: string; ms?: number; first?: number;
  usage?: Assisted["usage"]; pieces?: Assisted["pieces"]; left?: string[]; text?: string; changes?: Change[]; /** Where it was, to go back there. */ uri?: string; line?: number;
};
export type Detail = { n: number; system: string; prompt: string; raw: string };
export const KEYS = ["suggestions.mode", "suggestions.agent", "suggestions.model", "suggestions.effort", "suggestions.maxLines", "suggestions.edits", "suggestions.delay", "suggestions.languagesOff", "suggestions.contextEdits", "suggestions.contextFiles",
  "suggestions.contextProblems", "suggestions.contextChat", "suggestions.dailyLimit", "suggestions.pauseAt", "commit.agent", "commit.model", "commit.effort", "commit.history", "commit.rules"] as const;
export type Key = (typeof KEYS)[number];
export type AssistView = { settings: Record<Key, any>; agents: AssistAgent[]; entries: Entry[]; today: number; /** Why it does not suggest by itself now. */ paused?: string; lang?: string };

type Repo = { rootUri: vscode.Uri; inputBox: { value: string }; ui?: { selected: boolean } };
const BEFORE = 7000, AFTER = 6000, TODAY = "doroko.today";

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
  let soon: ReturnType<typeof setTimeout> | undefined, slow = false;
  const tell = () => {
    const mode = conf<string>("suggestions.mode"), c = chosen("suggestions"), why = mode === "automatic" ? paused() : undefined;
    bar.text = working && slow ? "$(loading~spin) Suggest" : mode === "off" ? "$(circle-slash) Suggest" : why ? "$(debug-pause) Suggest" : mode === "automatic" ? "$(sparkle) Suggest" : "$(keyboard) Suggest";
    bar.tooltip = `Doroko suggestions: ${mode === "off" ? "off" : mode === "automatic" ? "while you type" : "on the shortcut"}${c ? `\n${c.name}${c.model ? `, ${c.model}` : ""}` : ""}${why ? `\nPaused: ${why}` : ""}`;
    if (ready()) bar.show(); else bar.hide();
    clearTimeout(soon); soon = setTimeout(changed, 120); // the page is not drawn anew for every step of it
  };
  const look = async () => { if (ready()) try { agents = await client.call<AssistAgent[]>("assist.agents"); } catch { /* an older Doroko, or later */ } tell(); };
  const timer = setInterval(() => void look(), 5 * 60_000);

  const keep = (e: Omit<Entry, "n" | "at" | "state">): Entry => { const x: Entry = { ...e, n: ++n, at: Date.now(), state: "asking" }; entries.unshift(x); for (const old of entries.splice(30)) details.delete(old.n); return x; };
  /** Asks, writes down what happened, and can be stopped. */
  async function ask(method: "assist.complete" | "assist.commit", e: Entry, p: Record<string, unknown>, token: vscode.CancellationToken): Promise<Assisted | null> {
    const id = randomBytes(8).toString("hex"), stop = token.onCancellationRequested(() => void client.call("assist.cancel", { id }).catch(() => {}));
    working++; const late = setTimeout(() => { slow = true; tell(); }, 600); tell();
    try {
      const r = await client.call<Assisted>(method, { ...p, id }, 125_000);
      Object.assign(e, { state: token.isCancellationRequested ? "stopped" : r.text || r.changes ? "offered" : "nothing", model: r.model, ms: r.ms, first: r.first, usage: r.usage, pieces: r.pieces, left: r.left, text: r.text.slice(0, 4000), changes: r.changes } satisfies Partial<Entry>);
      details.set(e.n, { n: e.n, system: r.system, prompt: r.prompt, raw: r.raw });
      const a = agents.find((x) => x.id === r.agent); if (a && r.plan !== undefined) a.plan = r.plan;
      failures = 0; until = 0;
      return token.isCancellationRequested ? null : r;
    } catch (x) {
      const why = (x as Error).message;
      if (token.isCancellationRequested) { e.state = "stopped"; return null; }
      e.state = "failed"; e.error = why;
      throw x;
    } finally { working--; clearTimeout(late); if (!working) slow = false; stop.dispose(); tell(); }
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
    const more: Piece[] = [];
    const docs = new Map<string, { doc: vscode.TextDocument; path: string }>();
    const tabs = new Set(vscode.window.tabGroups.all.flatMap((g) => g.tabs).flatMap((t) => t.input instanceof vscode.TabInputText ? [t.input.uri.toString()] : []));
    for (const d of vscode.workspace.textDocuments) { const p = placeOf(d); if (p && p.root === root && tabs.has(d.uri.toString())) docs.set(d.uri.toString(), { doc: d, path: p.path }); }
    if (conf("suggestions.contextChat")) { const wait = readChat(); if (!chat.text) await Promise.race([wait, new Promise((r) => setTimeout(r, 250))]); if (chat.id && chat.text && same(chat.root || "/", root)) more.push({ what: "The chat about this", text: chat.text }); }
    if (conf("suggestions.contextFiles")) {
      const near = words(before.slice(-1500) + after.slice(0, 500)), found = [...docs.values()].filter((d) => d.doc !== doc && d.doc.lineCount < 20_000).flatMap((d) => { const r = related(d.doc.getText(), near); return r ? [{ ...r, path: d.path }] : []; });
      for (const r of found.sort((a, b) => b.score - a.score).slice(0, 3)) more.push({ what: `Open file, from line ${r.from}`, path: r.path, text: r.text.slice(0, 1800) });
    }
    if (conf("suggestions.contextEdits")) for (const e of edits.recent(5).reverse()) { const d = docs.get(e.file); if (d) more.push({ what: `Changed ${Math.max(1, Math.round((Date.now() - e.at) / 1000))} s ago`, path: d.path, text: e.text }); }
    if (conf("suggestions.contextProblems")) {
      const bad = vscode.languages.getDiagnostics(doc.uri).filter((x) => x.severity <= vscode.DiagnosticSeverity.Warning && Math.abs(x.range.start.line - pos.line) <= 12).slice(0, 5);
      if (bad.length) more.push({ what: "Problems near the cursor", text: bad.map((x) => `line ${x.range.start.line + 1}: ${x.message.slice(0, 200)}`).join("\n") });
    }
    return more;
  }

  // ---------- at the cursor ----------
  const plain = (doc: vscode.TextDocument) => doc.getText().replaceAll("\r\n", "\n"), see = () => { for (const ed of vscode.window.visibleTextEditors) if (placeOf(ed.document)) edits.see(ed.document.uri.toString(), plain(ed.document)); };
  const placeAt = (doc: vscode.TextDocument, pos: vscode.Position): Place => { const all = plain(doc), at = doc.getText(new vscode.Range(new vscode.Position(0, 0), pos)).replaceAll("\r\n", "\n").length; return { uri: doc.uri.toString(), before: all.slice(0, at), after: all.slice(at) }; };
  let ghost: Ghost | undefined, held: { n: number; changes: Change[] } | undefined, none = "", lists = "";
  /** The one request under way. It goes on while the person types what it may say, so each key does not start another. */
  let going: { at: Place; stop: vscode.CancellationTokenSource; done: Promise<unknown> } | undefined;
  const next = nextEdits(ctx, (id) => { const e = entries.find((x) => x.n === id); if (e) e.state = "used"; tell(); });
  const quit = () => { going?.stop.cancel(); going = undefined; };
  const allowed = (lang: string) => conf<string>("suggestions.mode") === "automatic" && !conf<string[]>("suggestions.languagesOff").includes(lang) && !paused();
  const wait = () => Math.min(5000, Math.max(150, conf<number>("suggestions.delay") || 350));
  async function request(doc: vscode.TextDocument, pos: vscode.Position, at: Place, you: boolean, only: boolean): Promise<void> {
    const place = placeOf(doc), who = chosen("suggestions"); if (!place || !who) return;
    quit(); next.drop();
    const stop = new vscode.CancellationTokenSource(), key = JSON.stringify(at);
    const mine: NonNullable<typeof going> = going = { at, stop, done: Promise.resolve() };
    mine.done = (async () => {
      if (!you) void ctx.globalState.update(TODAY, { day: day(), n: today() + 1 });
      const before = at.before.slice(-BEFORE), after = at.after.slice(0, AFTER), more = await around(doc, pos, place.root, before, after); if (stop.token.isCancellationRequested) return;
      const e = keep({ kind: "code", where: `${place.path}:${pos.line + 1}`, by: you ? "you" : "itself", agent: who.name, uri: at.uri, line: pos.line, ...(who.model ? { model: who.model } : {}) });
      try {
        const r = await ask("assist.complete", e, { root: place.root, path: place.path, lang: doc.languageId, before, after, more, lines: Math.min(MOST_LINES, Math.max(1, Math.round(conf<number>("suggestions.maxLines")) || 20)), edits: conf<boolean>("suggestions.edits"), ...(only ? { only: true } : {}), agent: who.agent, model: who.model, effort: who.effort }, stop.token);
        if (!r) return;
        if (r.text) { ghost = { ...at, text: r.text, n: e.n }; held = r.changes ? { n: e.n, changes: r.changes } : undefined; return; }
        none = key;
        const ed = vscode.window.activeTextEditor; // what it belongs to has to be as it was
        if (r.changes && ed?.document === doc && JSON.stringify(placeAt(doc, ed.selection.active)) === key && next.show(ed, r.changes, e.n)) return;
        e.state = "nothing"; tell();
        if (you) vscode.window.setStatusBarMessage("Doroko: no suggestion here", 4000);
      } catch (x) {
        const why = (x as Error).message;
        if (you) void vscode.window.showWarningMessage(`Doroko could not suggest anything: ${why}`);
        else if (/never sent|not sent/.test(why)) none = key;
        else { lastError = why; until = Date.now() + pauseAfter(++failures); tell(); }
      } finally { if (going === mine) going = undefined; }
    })();
    return mine.done as Promise<void>;
  }
  const provider: vscode.InlineCompletionItemProvider = {
    async provideInlineCompletionItems(doc, pos, c, token) {
      const mode = conf<string>("suggestions.mode"), you = c.triggerKind === vscode.InlineCompletionTriggerKind.Invoke;
      if (!ready() || mode === "off" || !placeOf(doc)) return null;
      const at = placeAt(doc, pos), offer = () => {
        const left = rest(ghost, at); if (!left?.text) return null;
        const pick = c.selectedCompletionInfo; // the list of words is open: only what goes on from its choice
        let text = left.text, range = new vscode.Range(pos, pos.translate(0, left.over));
        if (pick) { const typed = doc.getText(new vscode.Range(pick.range.start, pos)); if (!(typed + text).startsWith(pick.text)) return null; text = typed + text; range = new vscode.Range(pick.range.start, range.end); }
        return [new vscode.InlineCompletionItem(text, range, { command: "doroko.suggested", title: "", arguments: [ghost!.n] })];
      };
      const had = offer(); if (had) return had;
      if (mode !== "automatic" && !you) return null;
      if (going && typedOn(going.at, at)) { await Promise.race([going.done, new Promise((r) => token.onCancellationRequested(r))]); if (token.isCancellationRequested) return null; const now = offer(); if (now) return now; }
      if (!you) {
        if (c.selectedCompletionInfo || none === JSON.stringify(at) || !allowed(doc.languageId) || !goodSpot(at.before, at.after)) return null;
        await new Promise((r) => setTimeout(r, wait())); if (token.isCancellationRequested) return null;
      }
      await Promise.race([request(doc, pos, at, you, false), new Promise((r) => token.onCancellationRequested(r))]);
      return token.isCancellationRequested ? null : offer();
    },
  };
  /** After a change to code that was there, what follows from it elsewhere. Where something is being written the provider above asks. */
  let pausing: ReturnType<typeof setTimeout> | undefined;
  const later = (ed: vscode.TextEditor) => {
    clearTimeout(pausing);
    pausing = setTimeout(() => {
      if (!ready() || ed !== vscode.window.activeTextEditor || !ed.selection.isEmpty || !conf<boolean>("suggestions.edits") || !allowed(ed.document.languageId)) return;
      const pos = ed.selection.active, at = placeAt(ed.document, pos), last = edits.recent(1)[0], key = JSON.stringify(at);
      if (!last || last.file !== at.uri || !/^- .*\S/m.test(last.text) || none === key || lists === last.text || goodSpot(at.before, at.after) || rest(ghost, at)?.text || (going && typedOn(going.at, at))) return;
      lists = last.text; void request(ed.document, pos, at, false, true);
    }, wait() + 250);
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
    "doroko.suggested": (id: number) => { const e = entries.find((x) => x.n === id); if (e) e.state = "used"; const c = held?.n === id ? held : undefined; ghost = undefined; held = undefined; tell(); const ed = vscode.window.activeTextEditor; if (c && ed) setTimeout(() => next.show(ed, c.changes, id), 30); } })) ctx.subscriptions.push(vscode.commands.registerCommand(id, run as (...a: any[]) => unknown));
  ctx.subscriptions.push(bar, { dispose: () => { clearInterval(timer); clearTimeout(pausing); clearTimeout(soon); quit(); writing?.cancel(); } },
    vscode.languages.registerInlineCompletionItemProvider({ scheme: "file" }, provider),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("doroko")) { ghost = undefined; none = ""; lists = ""; tell(); } }),
    vscode.window.onDidChangeActiveTextEditor(() => changed()),
    vscode.window.onDidChangeVisibleTextEditors(see),
    vscode.workspace.onDidChangeTextDocument((e) => {
      const c = e.contentChanges.at(-1), uri = e.document.uri.toString(); if (!c || !placeOf(e.document)) return;
      const ed = vscode.window.visibleTextEditors.find((x) => x.document === e.document), text = plain(e.document);
      if (!ed || c.text.length > 5000 || c.rangeLength > 5000) return edits.see(uri, text); // it was loaded again, or changed by something else
      edits.note(uri, c.range.start.line, text);
      if (next.own) clearTimeout(pausing); // a change it suggested itself asks for nothing more, and neither do spaces
      else if (ed === vscode.window.activeTextEditor && (c.rangeLength || c.text.trim())) later(ed);
    }));
  see();
  return {
    look, set,
    view: (): AssistView => { const why = paused(), l = lang(); return { settings: Object.fromEntries(KEYS.map((k) => [k, conf(k)])) as Record<Key, unknown>, agents, entries, today: today(), ...(why ? { paused: why } : {}), ...(l ? { lang: l } : {}) }; },
    detail: (id: number) => details.get(id),
    goto: async (id: number) => {
      const e = entries.find((x) => x.n === id); if (!e?.uri) return;
      const at = new vscode.Position(e.line ?? 0, 0); await vscode.window.showTextDocument(vscode.Uri.parse(e.uri), { selection: new vscode.Range(at, at) });
    },
    clear: () => { entries.length = 0; details.clear(); tell(); },
    chat: (id?: string) => { if (id !== chat.id) chat = { ...(id ? { id } : {}), at: 0, text: "", root: "" }; },
  };
}
