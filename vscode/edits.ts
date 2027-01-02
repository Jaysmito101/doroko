import * as vscode from "vscode";
import { spotOf, type Change, type Spot } from "../shared/assist.ts";

/**
 * Changes in lines that are there already, shown in the editor one after the other: what goes is red, what comes is green. Tab takes it, or first
 * goes there when it is out of sight; Escape drops them. Ghost text can only add at the cursor, so these are drawn with decorations.
 */
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const cols = (s: string, tab: number) => s.replace(/\t/g, " ".repeat(tab));
/** The new lines as a picture, since a decoration holds only one line of text. */
function picture(lines: string[], tab: number): vscode.Uri {
  const conf = vscode.workspace.getConfiguration("editor"), size = conf.get<number>("fontSize") || 14, set = conf.get<number>("lineHeight") || 0, high = Math.round(set >= 8 ? set : size * (set || (process.platform === "darwin" ? 1.5 : 1.35)));
  const dark = [vscode.ColorThemeKind.Dark, vscode.ColorThemeKind.HighContrast].includes(vscode.window.activeColorTheme.kind), [bg, edge, fg] = dark ? ["#16281d", "#2f6b46", "#d6e5db"] : ["#e8f8ec", "#8fcfa3", "#1d2b22"];
  const rows = (lines.length > 30 ? [...lines.slice(0, 29), `… ${lines.length - 29} more lines`] : lines).map((l) => cols(l, tab).slice(0, 160)), wide = Math.ceil(Math.max(...rows.map((l) => l.length), 4) * size * 0.61 + 16), tall = rows.length * high + 2;
  return vscode.Uri.parse("data:image/svg+xml;base64," + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${wide}" height="${tall}"><rect x=".5" y=".5" width="${wide - 1}" height="${tall - 1}" rx="2" fill="${bg}" stroke="${edge}"/><g font-family="${esc(conf.get<string>("fontFamily") || "monospace")}" font-size="${size}" fill="${fg}" xml:space="preserve">${rows.map((l, i) => `<text x="8" y="${Math.round(i * high + high * 0.5 + size * 0.36 + 1)}">${esc(l)}</text>`).join("")}</g></svg>`).toString("base64"));
}
/** What differs between two lines, in whole words. */
export function wordsApart(a: string, b: string): { from: number; to: number; text: string } {
  let s = 0, e = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const word = (c?: string) => !!c && /[\w$]/.test(c);
  while (s > 0 && word(a[s - 1]) && (word(a[s]) || word(b[s]))) s--;
  while (e > 0 && word(a[a.length - e]) && (word(a[a.length - e - 1]) || word(b[b.length - e - 1]))) e--;
  return { from: s, to: a.length - e, text: b.slice(s, b.length - e) };
}

export function nextEdits(ctx: vscode.ExtensionContext, used: (n: number) => void) {
  const color = (id: string) => new vscode.ThemeColor(id);
  const gone = vscode.window.createTextEditorDecorationType({ backgroundColor: color("diffEditor.removedTextBackground"), isWholeLine: true }), cut = vscode.window.createTextEditorDecorationType({ backgroundColor: color("diffEditor.removedTextBackground"), textDecoration: "line-through" });
  const come = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed }), hint = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed }), all = [gone, cut, come, hint];
  let now: { ed: vscode.TextEditor; spot: Spot; n: number } | undefined, queue: Change[] = [], own = false;
  const textOf = (ed: vscode.TextEditor) => ed.document.getText().replaceAll("\r\n", "\n");
  const wipe = () => { if (now) for (const d of all) now.ed.setDecorations(d, []); now = undefined; void vscode.commands.executeCommand("setContext", "doroko.edit", false); };
  const drop = () => { queue = []; if (now) wipe(); };
  const seen = () => !!now && now.ed.visibleRanges.some((r) => now!.spot.line >= r.start.line && now!.spot.line <= r.end.line);
  const draw = () => {
    if (!now) return;
    const { ed, spot } = now, doc = ed.document, tab = Number(ed.options.tabSize) || 4, end = (l: number) => doc.lineAt(Math.min(doc.lineCount - 1, Math.max(0, l))).range.end, added: vscode.DecorationOptions[] = [], at = (p: vscode.Position) => new vscode.Range(p, p);
    let lines: vscode.Range[] = [], piece: vscode.Range[] = [];
    if (spot.old.length === 1 && spot.new.length === 1) {
      const w = wordsApart(doc.lineAt(spot.line).text, spot.new[0]!);
      if (w.to > w.from) piece = [new vscode.Range(spot.line, w.from, spot.line, w.to)];
      if (w.text) added.push({ range: at(new vscode.Position(spot.line, w.to)), renderOptions: { after: { contentText: cols(w.text, tab).replaceAll(" ", "\u00a0").slice(0, 400), backgroundColor: color("diffEditor.insertedTextBackground"), color: color("editor.foreground") } } });
    } else {
      if (spot.old.length) lines = [new vscode.Range(spot.line, 0, spot.line + spot.old.length - 1, 0)];
      const first = spot.old.length ? spot.line : Math.max(0, spot.line - 1);
      if (spot.new.length) { // beside the lines it stands for
        let far = 0; for (let l = first; l < Math.min(doc.lineCount, first + Math.max(spot.old.length, spot.new.length)); l++) far = Math.max(far, cols(doc.lineAt(l).text, tab).length);
        added.push({ range: at(end(first)), renderOptions: { after: { contentIconPath: picture(spot.new, tab), textDecoration: `none; position: absolute; top: 0; left: ${Math.min(far, 90) + 3}ch; z-index: 20; pointer-events: none` } } });
      }
    }
    ed.setDecorations(gone, lines); ed.setDecorations(cut, piece); ed.setDecorations(come, added);
    const here = seen(), single = piece.length || added.length && !lines.length && spot.old.length === 1;
    ed.setDecorations(hint, here && !single ? [] : [{ range: at(end(here ? spot.line : ed.selection.active.line)), renderOptions: { after: { contentText: here ? "Tab" : `Tab: change in line ${spot.line + 1} ${spot.line > ed.selection.active.line ? "↓" : "↑"}`, margin: "0 0 0 2ch", color: color("editorCodeLens.foreground"), fontStyle: "italic" } } }]);
  };
  const next = (ed: vscode.TextEditor, n: number) => {
    wipe();
    for (let c = queue.shift(); c; c = queue.shift()) {
      const spot = spotOf(textOf(ed), c, ed.selection.active.line);
      if (spot) { now = { ed, spot, n }; void vscode.commands.executeCommand("setContext", "doroko.edit", true); draw(); return true; }
    }
    return false;
  };
  const take = async () => {
    if (!now) return;
    const { ed, spot, n } = now, doc = ed.document;
    if (!seen()) { const p = new vscode.Position(Math.min(spot.line, doc.lineCount - 1), 0); ed.selection = new vscode.Selection(p, p); ed.revealRange(new vscode.Range(p, p), vscode.TextEditorRevealType.InCenter); setTimeout(draw, 60); return; }
    const text = spot.new.join("\n"), last = spot.line + spot.old.length - 1; own = true;
    try {
      const ok = await ed.edit((b) => {
        if (!spot.old.length) { if (spot.line >= doc.lineCount) b.insert(doc.lineAt(doc.lineCount - 1).range.end, "\n" + text); else b.insert(new vscode.Position(spot.line, 0), text + "\n"); }
        else if (spot.new.length) b.replace(new vscode.Range(new vscode.Position(spot.line, 0), doc.lineAt(last).range.end), text);
        else b.delete(last + 1 < doc.lineCount ? new vscode.Range(spot.line, 0, last + 1, 0) : new vscode.Range(spot.line ? doc.lineAt(spot.line - 1).range.end : new vscode.Position(0, 0), doc.lineAt(last).range.end));
      });
      if (!ok) return drop();
      const p = doc.lineAt(Math.min(doc.lineCount - 1, Math.max(0, spot.line + spot.new.length - 1))).range.end; ed.selection = new vscode.Selection(p, p); used(n);
      next(ed, n);
    } finally { own = false; }
  };
  ctx.subscriptions.push(...all, vscode.commands.registerCommand("doroko.edit.take", take), vscode.commands.registerCommand("doroko.edit.drop", drop),
    vscode.workspace.onDidChangeTextDocument((e) => { if (!own && e.contentChanges.length && now?.ed.document === e.document) drop(); }),
    vscode.window.onDidChangeActiveTextEditor(() => drop()), vscode.window.onDidChangeTextEditorVisibleRanges((e) => { if (now?.ed === e.textEditor) draw(); }));
  return { drop, get own() { return own; }, show: (ed: vscode.TextEditor, changes: Change[], n: number) => { drop(); queue = [...changes]; return next(ed, n); } };
}
