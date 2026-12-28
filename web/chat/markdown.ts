// A small, safe markdown parser for agent replies. It produces a tree, never HTML: the renderer builds elements from it, so
// nothing an agent writes can inject markup or script. Only a few link schemes are ever active, and images are restricted to
// workspace images (doroko-image:) so a reply can't make the browser fetch from anywhere.
import { IMAGE_SCHEME } from "../../shared/agentchat.ts";

export type Inline =
  | { t: "text"; s: string }
  | { t: "code"; s: string }
  | { t: "b" | "i" | "s"; c: Inline[] }
  | { t: "a"; href: string; c: Inline[] }
  | { t: "img"; path: string; alt: string }
  | { t: "file"; path: string; c: Inline[] }
  | { t: "br" };
export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "h"; n: 1 | 2 | 3 | 4; c: Inline[] }
  | { t: "code"; lang: string; text: string; open: boolean }
  | { t: "list"; ordered: boolean; start: number; items: Block[][] }
  | { t: "quote"; c: Block[] }
  | { t: "hr" }
  | { t: "table"; head: Inline[][]; rows: Inline[][][] };

/** Only web and mail links are live; anything else (javascript:, data:, file:, …) stays plain text. */
/** Internal address for a link to another file in the same workspace (only produced by localizeLinks, never trusted from the text). */
export const FILE_SCHEME = "doroko-file:";
export function filePath(src: string): string | null {
  if (!src.startsWith(FILE_SCHEME)) return null;
  let p = src.slice(FILE_SCHEME.length);
  try { p = decodeURIComponent(p); } catch { return null; }
  if (!p || p.length > 400 || /[\x00-\x1f\x7f\\:]/.test(p) || p.split("/").some((s) => s === ".." || s === "" || s === ".")) return null;
  return p;
}

export const safeHref = (u: string): string | null => (/^(https?:\/\/|mailto:)[^\s<>"']+$/i.test(u.trim()) ? u.trim() : null);

/** Image path out of a doroko-image: address: relative, no traversal, no scheme tricks. */
export function imagePath(src: string): string | null {
  if (!src.startsWith(IMAGE_SCHEME)) return null;
  let p = src.slice(IMAGE_SCHEME.length).trim();
  try { p = decodeURIComponent(p); } catch { return null; }
  p = p.replace(/^\.\//, "");
  if (!p || p.length > 400 || /[\x00-\x1f\x7f\\:]/.test(p) || p.split("/").some((s) => s === ".." || s === "")) return null;
  return p;
}

// ---------------- back to text, for copying ----------------
const inlineMd = (l: Inline[], cell = false): string => l.map((n) => {
  switch (n.t) {
    case "text": return cell ? n.s.replace(/\|/g, "\\|") : n.s;
    case "code": { const s = cell ? n.s.replace(/\|/g, "\\|") : n.s; return s.includes("`") ? `\`\` ${s} \`\`` : `\`${s}\``; }
    case "b": return `**${inlineMd(n.c, cell)}**`;
    case "i": return `*${inlineMd(n.c, cell)}*`;
    case "s": return `~~${inlineMd(n.c, cell)}~~`;
    case "a": { const s = inlineMd(n.c, cell); return s === n.href ? s : `[${s}](${n.href})`; }
    case "file": return inlineMd(n.c, cell);
    case "img": return n.alt;
    case "br": return cell ? "<br>" : "\n";
  }
}).join("");
/** Blocks as markdown again. */
export const toMarkdown = (l: Block[]): string => l.map((b) => {
  switch (b.t) {
    case "p": return inlineMd(b.c);
    case "h": return `${"#".repeat(b.n)} ${inlineMd(b.c)}`;
    case "code": { const f = b.text.includes("```") ? "````" : "```"; return `${f}${b.lang}\n${b.text}\n${f}`; }
    case "hr": return "---";
    case "quote": return toMarkdown(b.c).split("\n").map((x) => x ? `> ${x}` : ">").join("\n");
    case "list": return b.items.map((it, i) => { const m = b.ordered ? `${b.start + i}. ` : "- "; return m + toMarkdown(it).replace(/\n+/g, (x) => (it.length > 1 && it[1]!.t === "list" ? "\n" : x) + " ".repeat(m.length)); }).join("\n");
    case "table": { const row = (r: Inline[][]) => `| ${r.map((c) => inlineMd(c, true)).join(" | ")} |`; return [row(b.head), `|${" --- |".repeat(b.head.length)}`, ...b.rows.map(row)].join("\n"); }
  }
}).join("\n\n");

// ---------------- inline ----------------
export function parseInline(src: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => { if (buf) { out.push({ t: "text", s: buf }); buf = ""; } };
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length && /[\\`*_{}\[\]()#+\-.!~|>]/.test(src[i + 1]!)) { buf += src[i + 1]; i += 2; continue; }
    if (ch === "`") {
      const m = /^(`+)([\s\S]*?[^`])\1(?!`)/.exec(src.slice(i));
      if (m) { flush(); out.push({ t: "code", s: m[2]!.replace(/^ (.*) $/s, "$1") }); i += m[0].length; continue; }
    }
    if (ch === "!" && src[i + 1] === "[") {
      const m = /^!\[([^\]\n]*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/.exec(src.slice(i));
      if (m) {
        flush();
        const path = imagePath(m[2]!);
        if (path) out.push({ t: "img", path, alt: m[1]! });
        else { const h = safeHref(m[2]!); out.push(h ? { t: "a", href: h, c: [{ t: "text", s: m[1] || "image" }] } : { t: "text", s: m[1] ? `[image: ${m[1]}]` : "[image]" }); }
        i += m[0].length; continue;
      }
    }
    if (ch === "[" && depth < 3) {
      const m = /^\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/.exec(src.slice(i));
      if (m) {
        const h = safeHref(m[2]!), fp = filePath(m[2]!);
        flush();
        if (h) out.push({ t: "a", href: h, c: parseInline(m[1]!, depth + 1) });
        else if (fp) out.push({ t: "file", path: fp, c: parseInline(m[1]!, depth + 1) });
        else out.push(...parseInline(m[1]!, depth + 1));
        i += m[0].length; continue;
      }
    }
    if ((ch === "*" || ch === "_" || ch === "~") && depth < 4) {
      const two = src.slice(i, i + 2);
      const dbl = (ch === "*" && two === "**") || (ch === "_" && two === "__") || (ch === "~" && two === "~~");
      const mark = dbl ? two : ch;
      if (ch !== "~" || dbl) {
        // underscores inside words (snake_case) are not emphasis
        const prev = i > 0 ? src[i - 1]! : " ";
        if (!(ch === "_" && /[A-Za-z0-9]/.test(prev))) {
          const end = findClose(src, i + mark.length, mark);
          if (end > i + mark.length) {
            flush();
            const inner = parseInline(src.slice(i + mark.length, end), depth + 1);
            out.push({ t: ch === "~" ? "s" : dbl ? "b" : "i", c: inner });
            i = end + mark.length; continue;
          }
        }
      }
    }
    if (ch === "h" && /^https?:\/\//.test(src.slice(i, i + 8)) && (i === 0 || /[\s(]/.test(src[i - 1]!))) {
      const m = /^https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/.exec(src.slice(i));
      if (m && safeHref(m[0])) { flush(); out.push({ t: "a", href: m[0], c: [{ t: "text", s: m[0] }] }); i += m[0].length; continue; }
    }
    if (ch === "\n") { flush(); out.push({ t: "br" }); i++; continue; }
    buf += ch; i++;
  }
  flush();
  return out;
}
function findClose(s: string, from: number, mark: string): number {
  for (let j = from; j < s.length; j++) {
    if (s[j] === "`") { const k = s.indexOf("`", j + 1); if (k < 0) return -1; j = k; continue; }
    if (s.startsWith(mark, j) && j > from && !/\s/.test(s[j - 1]!) && (mark.length === 2 || s[j + 1] !== mark)) {
      if (mark === "_" && /[A-Za-z0-9]/.test(s[j + 1] ?? " ")) continue;
      return j;
    }
  }
  return -1;
}

// ---------------- blocks ----------------
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/;
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const splitRow = (l: string) => l.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
const isTableSep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes("-");

export function parseMarkdown(src: string): Block[] {
  return blocks(src.replace(/\r\n?/g, "\n").split("\n"), 0);
}

function blocks(lines: string[], depth: number): Block[] {
  const out: Block[] = [];
  let i = 0;
  const para: string[] = [];
  const endPara = () => { if (para.length) { out.push({ t: "p", c: parseInline(para.join("\n")) }); para.length = 0; } };
  while (i < lines.length) {
    const line = lines[i]!;
    const f = FENCE.exec(line);
    if (f) {
      endPara();
      const mark = f[1]!, body: string[] = [];
      let closed = false; i++;
      while (i < lines.length) {
        if (new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}\\s*$`).test(lines[i]!)) { closed = true; i++; break; }
        body.push(lines[i]!); i++;
      }
      out.push({ t: "code", lang: f[2] ?? "", text: body.join("\n"), open: !closed }); // unclosed while streaming: shown as code so far
      continue;
    }
    if (!line.trim()) { endPara(); i++; continue; }
    const h = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) { endPara(); out.push({ t: "h", n: Math.min(4, h[1]!.length) as 1 | 2 | 3 | 4, c: parseInline(h[2]!) }); i++; continue; }
    if (/^ {0,3}([-*_])( *\1){2,}\s*$/.test(line)) { endPara(); out.push({ t: "hr" }); i++; continue; }
    if (/^ {0,3}>/.test(line) && depth < 4) {
      endPara();
      const q: string[] = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i]!)) { q.push(lines[i]!.replace(/^ {0,3}> ?/, "")); i++; }
      out.push({ t: "quote", c: blocks(q, depth + 1) }); continue;
    }
    if (i + 1 < lines.length && line.includes("|") && isTableSep(lines[i + 1]!)) {
      endPara();
      const head = splitRow(line).map((c) => parseInline(c)), rows: Inline[][][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) { rows.push(splitRow(lines[i]!).map((c) => parseInline(c))); i++; }
      out.push({ t: "table", head, rows: rows.slice(0, 200) }); continue;
    }
    const l = LIST.exec(line);
    if (l && depth < 4) {
      endPara();
      const ordered = /\d/.test(l[2]!), base = l[1]!.length;
      const items: Block[][] = [];
      const start = ordered ? parseInt(l[2]!, 10) : 1;
      while (i < lines.length) {
        const m = LIST.exec(lines[i]!);
        if (!m || m[1]!.length < base || m[1]!.length >= base + 2 && false) break;
        if (m[1]!.length > base) break;
        if (/\d/.test(m[2]!) !== ordered) break;
        const body = [m[3]!]; i++;
        while (i < lines.length) {
          const nx = lines[i]!;
          if (!nx.trim()) { if (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]!) && !LIST.test(lines[i + 1]!.trimStart()) === false) { body.push(""); i++; continue; } break; }
          const lm = LIST.exec(nx);
          if (lm && lm[1]!.length <= base) break;
          if (/^\s+\S/.test(nx) || lm) { body.push(nx.replace(new RegExp(`^ {0,${base + 2}}`), "")); i++; continue; }
          if (!FENCE.test(nx) && !/^ {0,3}(#{1,6}\s|>)/.test(nx)) { body.push(nx); i++; continue; } // lazy continuation
          break;
        }
        items.push(blocks(body, depth + 1));
        if (items.length >= 500) break;
      }
      out.push({ t: "list", ordered, start, items }); continue;
    }
    para.push(line); i++;
  }
  endPara();
  return out;
}

/**
 * For previewing a markdown FILE: its images are written relative to the file (`![x](img/a.png)`, `../a.png`, `/docs/a.png`). Turn those
 * into workspace image addresses (`doroko-image:path`), resolved against the file's folder. An address that would leave the workspace,
 * or that names a web or data address, is left as it is (and so never becomes an image).
 */
export function localizeImages(src: string, fileDir: string): string {
  return src.replace(/!\[([^\]\n]*)\]\(<?([^)\s>]+)>?((?:\s+"[^"]*")?)\)/g, (whole, alt: string, url: string, title: string) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//") || url.startsWith("#")) return whole; // has a scheme (http:, data:, …) or is protocol-relative
    let clean = url.split(/[?#]/)[0]!;
    try { clean = decodeURIComponent(clean); } catch { return whole; }
    const parts = clean.startsWith("/") ? [] : fileDir.split("/").filter(Boolean); // "/x" means the workspace root
    for (const seg of clean.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") { if (!parts.length) return whole; parts.pop(); continue; } // would leave the workspace
      parts.push(seg);
    }
    return parts.length ? `![${alt}](${IMAGE_SCHEME}${parts.map(encodeURIComponent).join("/")}${title})` : whole;
  });
}

/**
 * For previewing a markdown FILE: a link to another file (`[guide](docs/guide.md)`, `../README.md`, `/docs/a.md#part`) becomes an internal file
 * link, resolved against this file's folder. Anything with a scheme, an anchor-only link, a folder, or an address that would leave the workspace
 * is left as it is (and so is either a normal web link or plain text).
 */
export function localizeLinks(src: string, fileDir: string): string {
  return src.replace(/(?<!!)\[([^\]\n]+)\]\(<?([^)\s>]+)>?((?:\s+"[^"]*")?)\)/g, (whole, text: string, url: string, title: string) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//") || url.startsWith("#")) return whole;
    let clean = url.split(/[?#]/)[0]!;
    if (!clean || clean.endsWith("/")) return whole; // a folder is not a file
    try { clean = decodeURIComponent(clean); } catch { return whole; }
    const parts = clean.startsWith("/") ? [] : fileDir.split("/").filter(Boolean);
    for (const seg of clean.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") { if (!parts.length) return whole; parts.pop(); continue; }
      parts.push(seg);
    }
    return parts.length ? `[${text}](${FILE_SCHEME}${parts.map(encodeURIComponent).join("/")}${title})` : whole;
  });
}
