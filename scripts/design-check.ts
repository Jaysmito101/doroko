// Keeps new code on the design system (docs/design.md). What was made by hand before it existed is counted per file in web/design-baseline.json;
// a file may not go above its count, and that list may only shrink.
//   bun scripts/design-check.ts            what is new, and where
//   bun scripts/design-check.ts --update   write the counts down after a cleanup, or after code moved to another file. Never raises a total
//   bun scripts/design-check.ts --list web/styles/chat.css    everything found in the files with that in their name
// One that is right as it is says why, on its own line or the one above it: /* design-ok: the reason */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const KINDS = {
  colour: "a colour written by hand: use a colour token such as var(--text-2) or var(--danger-soft)",
  text: "a text size written by hand: use var(--fs-xs) to var(--fs-xl)",
  corner: "a corner written by hand: use var(--r-1) to var(--r-4), or 50% for something round",
  space: "a margin, padding or gap written by hand: use var(--sp-1) to var(--sp-6) (1px and 2px are fine)",
  button: "a bare <button>: use Button or IconButton, or Item for a row (web/ui.tsx)",
  select: "a native <select>: use Select (web/ui.tsx)",
} as const;
export type Kind = keyof typeof KINDS;
export type Find = { kind: Kind; line: number; text: string };
export type Counts = Record<string, Partial<Record<Kind, number>>>;

const ROOT = join(import.meta.dir, ".."), BASELINE = join(ROOT, "web/design-baseline.json");
const COLOUR = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])|\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch)\(/gi;
const NAMED = /(?<![\w-])(?:white|black|red|green|blue|orange|yellow|purple|pink|gray|grey)(?![\w-])/gi;
const OK = /design-ok:\s*\S/;
/** Comments become spaces, so line numbers stay. */
const blank = (s: string) => s.replace(/[^\n]/g, " ");
/** A px or rem length that no token was used for. Relative ones (em, %) follow what they sit in. */
const lengths = (value: string, from = 0) => [...value.replace(/var\([^()]*\)/g, "").matchAll(/(?<![\w.-])-?(\d*\.?\d+)(px|rem)\b/g)].filter((m) => Number(m[1]) > from).length;

function cssFinds(text: string): Find[] {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, blank), out: Find[] = [];
  // Each `name: value` up to its ; or }. A selector such as a:hover is followed by { and so is none.
  for (const m of css.matchAll(/(?<=[{;]\s*)([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)) {
    const name = m[1]!.toLowerCase(), value = m[2]!, line = css.slice(0, m.index).split("\n").length;
    const add = (kind: Kind, n: number) => { for (let i = 0; i < n; i++) out.push({ kind, line, text: `${name}: ${value.trim()}` }); };
    const bare = value.replace(/url\([^)]*\)|"[^"]*"|'[^']*'/g, "");
    add("colour", (bare.match(COLOUR)?.length ?? 0) + (/color|background|border|shadow|outline|fill|stroke/.test(name) ? bare.match(NAMED)?.length ?? 0 : 0));
    if (name === "font-size" || name === "font") add("text", Math.min(1, lengths(value.replace(/\/\s*[\d.]+(px|rem)/, ""))));
    if (/^border-(.+-)?radius$/.test(name)) add("corner", Math.min(1, lengths(value)));
    if (/^((margin|padding)(-.+)?|(row-|column-)?gap)$/.test(name)) add("space", lengths(value, 2));
  }
  return out;
}

const STYLED: [RegExp, Kind][] = [[/\bfontSize:\s*["'`]?\d/g, "text"], [/\bborderRadius:\s*["'`]?\d/g, "corner"], [/\b(?:margin|padding|gap)(?:Top|Right|Bottom|Left)?:\s*["'`]?\d/g, "space"]];
function tsxFinds(text: string): Find[] {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|\s)\/\/[^\n]*/g, blank), out: Find[] = [];
  const add = (kind: Kind, re: RegExp) => { for (const m of src.matchAll(re)) out.push({ kind, line: src.slice(0, m.index).split("\n").length, text: m[0] }); };
  add("colour", /["'`](?:#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})|(?:rgba?|hsla?|oklch)\([^"'`]*\))["'`]/gi);
  add("button", /<button\b/g);
  add("select", /<select\b/g);
  for (const [re, kind] of STYLED) add(kind, re);
  return out;
}

export function finds(file: string, text: string): Find[] {
  const lines = text.replace(/\r/g, "").split("\n");
  return (file.endsWith(".css") ? cssFinds : tsxFinds)(lines.join("\n")).filter((f) => !OK.test(lines[f.line - 1] ?? "") && !OK.test(lines[f.line - 2] ?? "")).sort((a, b) => a.line - b.line);
}

/** What is looked at: all styles and components, but not where the tokens and the shared components are made, nor tests. */
export function designFiles(root = ROOT): string[] {
  const own = new Set(["web/styles/tokens.css", "web/ui.tsx"]);
  return [...new Bun.Glob("web/**/*.{css,tsx}").scanSync(root)].map((f) => f.replaceAll("\\", "/")).filter((f) => !own.has(f) && !f.endsWith(".test.tsx")).sort();
}
export const countFinds = (all: Find[]) => { const c: Partial<Record<Kind, number>> = {}; for (const f of all) c[f.kind] = (c[f.kind] ?? 0) + 1; return c; };
export function countNow(root = ROOT): Counts {
  const now: Counts = {};
  for (const f of designFiles(root)) { const c = countFinds(finds(f, readFileSync(join(root, f), "utf8"))); if (Object.keys(c).length) now[f] = c; }
  return now;
}
export const baseline = (): Counts => existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};

export type Change = { file: string; kind: Kind; was: number; now: number };
export function compare(was: Counts, now: Counts): { more: Change[]; fewer: Change[] } {
  const more: Change[] = [], fewer: Change[] = [];
  for (const file of [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()) for (const kind of Object.keys(KINDS) as Kind[]) {
    const c = { file, kind, was: was[file]?.[kind] ?? 0, now: now[file]?.[kind] ?? 0 };
    if (c.now > c.was) more.push(c); else if (c.now < c.was) fewer.push(c);
  }
  return { more, fewer };
}
const total = (c: Counts, kind: Kind) => Object.values(c).reduce((n, f) => n + (f[kind] ?? 0), 0);
/** The kinds there would be more of in all: moving code to another file is fine, adding is not. */
export const raised = (was: Counts, now: Counts) => (Object.keys(KINDS) as Kind[]).filter((k) => total(now, k) > total(was, k));

/** The lines of a file changed since the last commit; undefined when Git cannot say or nothing did. */
function changedLines(file: string): Set<number> | undefined {
  try {
    const p = Bun.spawnSync(["git", "diff", "-U0", "HEAD", "--", file], { cwd: ROOT, stdout: "pipe", stderr: "ignore" }), out = new Set<number>();
    for (const m of p.stdout.toString().matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) for (let i = 0; i < Number(m[2] ?? 1); i++) out.add(Number(m[1]) + i);
    return out.size ? out : undefined;
  } catch { return undefined; }
}
/** What went wrong and what to do about it, in words an agent can follow; empty when all is well. */
export function report(was = baseline(), now = countNow()): string {
  const { more } = compare(was, now), out: string[] = [];
  for (const c of more) {
    const all = finds(c.file, readFileSync(join(ROOT, c.file), "utf8")).filter((f) => f.kind === c.kind), changed = changedLines(c.file), mine = changed && all.filter((f) => changed.has(f.line)), show = mine?.length ? mine : all;
    out.push(`${c.file}: ${c.now - c.was} more than allowed (${c.was}). It has ${KINDS[c.kind]}`, ...show.slice(0, 8).map((f) => `  ${c.file}:${f.line}  ${f.text.replace(/\s+/g, " ").slice(0, 100)}`), ...(show.length > 8 ? [`  and ${show.length - 8} more: bun scripts/design-check.ts --list ${c.file}`] : []));
  }
  if (more.length) out.push("See docs/design.md. If one is right as it is, say why beside it: /* design-ok: the reason */", "If you only moved code to another file: bun scripts/design-check.ts --update");
  return out.join("\n");
}
/** What was cleaned up and is not written down yet. No reason to fail: several cleanups at once would trip over each other in that one file. */
export function cleaned(was = baseline(), now = countNow()): string {
  const { fewer } = compare(was, now);
  return fewer.length ? `Fewer handmade styles than written down, thank you: ${fewer.map((c) => `${c.file} ${c.kind} ${c.was} -> ${c.now}`).join(", ")}\nWrite it down, so they stay gone: bun scripts/design-check.ts --update` : "";
}

if (import.meta.main) {
  const [what, which = ""] = process.argv.slice(2);
  if (what === "--list") {
    for (const f of designFiles().filter((f) => f.includes(which.replaceAll("\\", "/")))) for (const x of finds(f, readFileSync(join(ROOT, f), "utf8"))) console.log(`${f}:${x.line}  ${x.kind}  ${x.text.replace(/\s+/g, " ").slice(0, 120)}`);
  } else if (what === "--update") {
    const now = countNow(), up = existsSync(BASELINE) ? raised(baseline(), now) : [];
    if (up.length) { console.error(`There are more than before of: ${up.join(", ")}. The list may only shrink.\n${report()}`); process.exit(1); }
    writeFileSync(BASELINE, "{\n" + Object.entries(now).map(([f, c]) => `  ${JSON.stringify(f)}: ${JSON.stringify(c)}`).join(",\n") + "\n}\n");
    console.log((Object.keys(KINDS) as Kind[]).map((k) => `${k} ${total(now, k)}`).join(", "));
  } else {
    const said = report();
    if (said) { console.error(said); process.exit(1); }
    console.log(cleaned() || "Nothing new beside the design system.");
  }
}
