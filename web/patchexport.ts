// Exports of a continuous patch report: Markdown (images as public share links, inline as data URIs, or as files next to it),
// HTML for pasting into docs and mail, and a .zip with the Markdown, its images and the patch. Pure functions, so they are easy to test.
// Doroko itself is private: an export never links to the dashboard, and only the images you share become public (server/shares.ts).
import type { ContinuousProposal, ContinuousTaskSummary, PatchRevision, ReviewAttachment } from "../shared/continuous.ts";
import { parseMarkdown, type Block, type Inline } from "./chat/markdown.ts";
import { embedAttachments, splitDiff, withoutTitleHeading } from "./patchmodel.ts";

/** An attachment with its bytes, as the device sends them (base64). */
export type LoadedAttachment = { att: ReviewAttachment; mime: string; base64: string };
export type ReportOptions = {
  /** "links": images point at public share links (see `links`); "inline": data: URIs inside the Markdown (one self-contained file); "files": images/<name> (for the .zip); "none": images left out */
  images: "inline" | "files" | "links" | "none";
  /** Start with the title as a heading (default). A pull request already shows its title, so its body leaves it out. */
  heading?: boolean;
  /** attachment id -> public link, for images: "links" */
  links?: Map<string, string>;
  /** Unique public 1×1 image URL that counts views; invisible to readers. Hosts may proxy or cache this request. */
  trackerUrl?: string;
  includeDiff: boolean;
  includeNotes: boolean;
  stateLabel: string;
  /** Section ids (see reportOutline) to leave out: "summary", "images", "notes", "comments", "feedback", "diff", or an explanation section. */
  omit?: string[];
};

/** One part of the agent's explanation, split at its top heading level. `x:intro` is the text before the first heading. */
export type ExplanationSection = { id: string; title: string; text: string };

/**
 * Splits an explanation into sections at its highest heading level (## in practice: the title heading is already removed), ignoring
 * anything that looks like a heading inside a code block. Joining every section's text gives back the original.
 */
export function explanationSections(body: string): ExplanationSection[] {
  const lines = body.split("\n");
  const heads: { i: number; level: number; title: string }[] = [];
  let open: { ch: string; len: number } | null = null;
  lines.forEach((line, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (f) {
      const ch = f[1]![0]!, len = f[1]!.length;
      if (!open) open = { ch, len };
      else if (ch === open.ch && len >= open.len && !f[2]!.trim()) open = null;
      return;
    }
    if (open) return;
    const h = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) heads.push({ i, level: h[1]!.length, title: h[2]!.replace(/[*_`]/g, "").trim() });
  });
  if (!heads.length) return body.trim() ? [{ id: "x:intro", title: "Explanation", text: body }] : [];
  const top = Math.min(...heads.map((h) => h.level));
  const cuts = heads.filter((h) => h.level === top);
  const out: ExplanationSection[] = [];
  const intro = lines.slice(0, cuts[0]!.i).join("\n");
  if (intro.trim()) out.push({ id: "x:intro", title: "Introduction", text: intro });
  cuts.forEach((h, k) => out.push({ id: `x:${k + 1}`, title: h.title || `Section ${k + 1}`, text: lines.slice(h.i, cuts[k + 1]?.i ?? lines.length).join("\n") }));
  return out;
}

export type OutlineItem = { id: string; title: string; explanation?: boolean };
/** The sections a report of this revision can have, in order, for choosing which to keep. Only sections with content are listed. */
export function reportOutline(proposal: ContinuousProposal, revision: PatchRevision): OutlineItem[] {
  const placeholder = revision.explanation.startsWith("This saved patch predates attached explanation documents.");
  const { text, used } = placeholder ? { text: "", used: new Set<string>() } : embedAttachments(withoutTitleHeading(revision.explanation, proposal.title), revision.attachments);
  const items: OutlineItem[] = [{ id: "summary", title: "Summary line (state, size, branch)" }];
  for (const s of explanationSections(text)) items.push({ id: s.id, title: s.title, explanation: true });
  if (revision.attachments.some((a) => a.kind === "image" && !used.has(a.id))) items.push({ id: "images", title: "More images" });
  if (revision.attachments.some((a) => a.kind === "text")) items.push({ id: "notes", title: "Notes and CLI output" });
  if (revision.reviewComments?.length) items.push({ id: "comments", title: "Review comments" });
  if (revision.feedback) items.push({ id: "feedback", title: "Feedback sent with the last rework" });
  if (revision.diff) items.push({ id: "diff", title: "Code changes" });
  return items;
}
export type ReportFile = { path: string; bytes: Uint8Array; mime: string };
export type Report = { title: string; markdown: string; html: string; files: ReportFile[]; fileName: string };

const decode64 = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const utf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A code fence longer than any run of backticks inside, so the content can never close it early. */
export function fence(text: string, lang = "") {
  const run = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = "`".repeat(run + 1);
  return `${f}${lang}\n${text.replace(/\n$/, "")}\n${f}`;
}

/** A file name that is safe on every system and inside a zip: no folders, no control or reserved characters. */
export function safeName(name: string, fallback: string) {
  const clean = name.replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, "_").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 100);
  return clean || fallback;
}
export const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "patch";

/** Builds every export of one revision of a patch. */
export function buildReport(task: ContinuousTaskSummary, proposal: ContinuousProposal, revision: PatchRevision, loaded: LoadedAttachment[], opts: ReportOptions): Report {
  const byId = new Map(loaded.map((l) => [l.att.id, l]));
  const files: ReportFile[] = [];
  const taken = new Set<string>();
  const imageUrl = new Map<string, string>();
  for (const l of loaded.filter((x) => x.att.kind === "image")) {
    if (opts.images === "none") continue;
    if (opts.images === "links") { const u = opts.links?.get(l.att.id); if (u) imageUrl.set(l.att.id, u); continue; }
    if (opts.images === "inline") { imageUrl.set(l.att.id, `data:${l.mime};base64,${l.base64}`); continue; }
    let name = safeName(l.att.name, `image-${l.att.id.slice(0, 6)}`);
    if (taken.has(name.toLowerCase())) name = `${l.att.id.slice(0, 6)}-${name}`;
    taken.add(name.toLowerCase());
    const path = `images/${name}`;
    files.push({ path, bytes: decode64(l.base64), mime: l.mime });
    imageUrl.set(l.att.id, path.split("/").map(encodeURIComponent).join("/"));
  }
  // HTML is pasted elsewhere: a public link when there is one, otherwise the image itself
  const imageHtmlSrc = (id: string) => { if (opts.images === "links" && opts.links?.has(id)) return opts.links.get(id); const l = byId.get(id); return l ? `data:${l.mime};base64,${l.base64}` : undefined; };

  const diffFiles = splitDiff(revision.diff, revision.files);
  const added = diffFiles.reduce((n, f) => n + f.added, 0), removed = diffFiles.reduce((n, f) => n + f.removed, 0);
  const placeholder = revision.explanation.startsWith("This saved patch predates attached explanation documents.");
  const { text: full, used } = placeholder ? { text: "", used: new Set<string>() } : embedAttachments(withoutTitleHeading(revision.explanation, proposal.title), revision.attachments);
  const omit = new Set(opts.omit ?? []);
  // Sections you left out are gone, along with their images (those do not come back under "More images": `used` covers the whole text).
  const body = omit.size ? explanationSections(full).filter((s) => !omit.has(s.id)).map((s) => s.text).join("\n").trim() : full;
  const showSummary = !omit.has("summary");
  const includeDiff = opts.includeDiff && !omit.has("diff");
  const loose = omit.has("images") ? [] : revision.attachments.filter((a) => a.kind === "image" && !used.has(a.id) && imageUrl.has(a.id));
  const notes = opts.includeNotes && !omit.has("notes") ? revision.attachments.filter((a) => a.kind === "text" && byId.has(a.id)) : [];
  const comments = omit.has("comments") ? [] : revision.reviewComments ?? [];
  const feedback = omit.has("feedback") ? "" : revision.feedback;

  const meta = [
    `**${opts.stateLabel}**`,
    `${revision.files.length} file${revision.files.length === 1 ? "" : "s"}`,
    `+${added} −${removed}`,
    `${revision.codeLines} of ${task.maxCodeLines} code lines`,
    `revision ${revision.revision}`,
  ].join(" · ");
  const where = [`Base \`${proposal.baseCommit.slice(0, 10)}\` on ${task.baseBranch}`, proposal.branch ? `approved as \`${proposal.branch}\`` : ""].filter(Boolean).join(" · ");

  // ---- Markdown
  const md: string[] = [...(opts.heading === false ? [] : [`# ${proposal.title}`, ""]), ...(showSummary ? [meta, "", where, ""] : [])];
  const linked = body.replace(/\]\(doroko-image:attachment\/([0-9a-f]{16})/g, (whole, id: string) => imageUrl.has(id) ? `](${imageUrl.get(id)}` : whole);
  // An image with no usable address (left out, or its link could not be made) goes away entirely rather than pointing at Doroko.
  const finished = linked.replace(/!\[[^\]\n]*\]\(doroko-image:attachment\/[0-9a-f]{16}[^)\n]*\)\n?/g, "");
  if (body) md.push(finished.trim(), "");
  else if (placeholder && !omit.has("x:intro")) md.push("_This patch was saved before explanation documents existed._", "");
  if (loose.length) { md.push("## More images", ""); for (const a of loose) md.push(`![${a.name.replace(/[[\]]/g, "")}](${imageUrl.get(a.id)})`, ""); }
  if (notes.length) { md.push("## Notes and CLI output", ""); for (const a of notes) md.push(`### ${a.name}`, "", fence(utf8(decode64(byId.get(a.id)!.base64)), "text"), ""); }
  if (comments.length) { md.push("## Review comments", ""); for (const c of comments) md.push(`- \`${c.file}:${c.line}\` (${c.side}): ${c.text.replace(/\n+/g, " ")}`); md.push(""); }
  if (feedback) md.push("## Feedback sent with the last rework", "", feedback, "");
  if (includeDiff && revision.diff) {
    md.push("## Changes", "");
    for (const f of diffFiles) md.push(`- \`${f.path}\` +${f.added} −${f.removed}`);
    md.push("", fence(revision.diff, "diff"), "");
  }
  if (opts.trackerUrl) md.push(`![](${opts.trackerUrl})`, "");
  const markdown = md.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";

  // ---- HTML (for pasting into a document, a wiki or an email: images always inline)
  const h: string[] = [`<h1>${esc(proposal.title)}</h1>`, ...(showSummary ? [`<p>${inlineHtml(parseMarkdown(meta)[0])}</p>`, `<p>${inlineHtml(parseMarkdown(where)[0])}</p>`] : [])];
  if (body) h.push(markdownToHtml(body, (path, alt) => { const id = /^attachment\/([0-9a-f]{16})$/.exec(path)?.[1]; const src = id && imageHtmlSrc(id); return src ? `<img src="${esc(src)}" alt="${esc(alt)}" style="max-width:100%">` : undefined; }));
  else if (placeholder && !omit.has("x:intro")) h.push("<p><em>This patch was saved before explanation documents existed.</em></p>");
  const looseHtml = omit.has("images") || opts.images === "none" ? [] : revision.attachments.filter((a) => a.kind === "image" && !used.has(a.id) && byId.has(a.id));
  if (looseHtml.length) { h.push("<h2>More images</h2>"); for (const a of looseHtml) h.push(`<p><img src="${esc(imageHtmlSrc(a.id)!)}" alt="${esc(a.name)}" style="max-width:100%"></p>`); }
  if (notes.length) { h.push("<h2>Notes and CLI output</h2>"); for (const a of notes) h.push(`<h3>${esc(a.name)}</h3><pre>${esc(utf8(decode64(byId.get(a.id)!.base64)))}</pre>`); }
  if (comments.length) h.push("<h2>Review comments</h2><ul>" + comments.map((c) => `<li><code>${esc(`${c.file}:${c.line}`)}</code> (${c.side}): ${esc(c.text)}</li>`).join("") + "</ul>");
  if (feedback) h.push("<h2>Feedback sent with the last rework</h2>" + markdownToHtml(feedback, () => undefined));
  if (includeDiff && revision.diff) h.push("<h2>Changes</h2><ul>" + diffFiles.map((f) => `<li><code>${esc(f.path)}</code> +${f.added} −${f.removed}</li>`).join("") + `</ul><pre>${esc(revision.diff)}</pre>`);
  if (opts.trackerUrl) h.push(`<img src="${esc(opts.trackerUrl)}" width="1" height="1" alt="" aria-hidden="true" style="width:1px;height:1px;opacity:0;overflow:hidden">`);
  const html = h.join("\n");

  return { title: proposal.title, markdown, html, files, fileName: slug(proposal.title) };
}

/** GitHub refuses a pull request body over 65,536 characters; stay a little under it. */
export const PR_BODY_LIMIT = 65_000;

/**
 * The export's Markdown, shaped for a pull request body: no title heading (the PR has its own), never embedded images (GitHub does not
 * show data: URIs), and kept under GitHub's size limit by dropping the bulkiest optional parts first: the diff (the PR shows it anyway),
 * then the notes, and only then shortening the text. The tracker, if any, always stays at the end.
 */
export function pullRequestBody(task: ContinuousTaskSummary, proposal: ContinuousProposal, revision: PatchRevision, loaded: LoadedAttachment[], opts: ReportOptions): { body: string; dropped: string[] } {
  const base: ReportOptions = { ...opts, heading: false, images: opts.images === "links" ? "links" : "none" };
  const dropped: string[] = [];
  let r = buildReport(task, proposal, revision, loaded, base);
  if (r.markdown.length > PR_BODY_LIMIT && base.includeDiff) { base.includeDiff = false; dropped.push("the diff"); r = buildReport(task, proposal, revision, loaded, base); }
  if (r.markdown.length > PR_BODY_LIMIT && base.includeNotes) { base.includeNotes = false; dropped.push("notes and CLI output"); r = buildReport(task, proposal, revision, loaded, base); }
  if (r.markdown.length <= PR_BODY_LIMIT) return { body: r.markdown, dropped };
  const tracker = opts.trackerUrl ? `![](${opts.trackerUrl})` : "";
  const keep = PR_BODY_LIMIT - tracker.length - 80;
  dropped.push("the end of the explanation");
  return { body: `${r.markdown.slice(0, keep).trimEnd()}\n\n_… shortened to fit GitHub's limit._\n\n${tracker}`.trimEnd() + "\n", dropped };
}

// ---------------------------------------------------------------- Markdown -> HTML, from the same safe tree the page renders
function inlineHtml(block: Block | undefined): string { return block && "c" in block && Array.isArray(block.c) ? inl(block.c as Inline[], () => undefined) : ""; }
function inl(nodes: Inline[], img: (path: string, alt: string) => string | undefined): string {
  return nodes.map((n) => {
    switch (n.t) {
      case "text": return esc(n.s);
      case "code": return `<code>${esc(n.s)}</code>`;
      case "b": return `<strong>${inl(n.c, img)}</strong>`;
      case "i": return `<em>${inl(n.c, img)}</em>`;
      case "s": return `<s>${inl(n.c, img)}</s>`;
      case "a": return `<a href="${esc(n.href)}">${inl(n.c, img)}</a>`;
      case "br": return "<br>";
      case "file": return inl(n.c, img);
      case "img": return img(n.path, n.alt) ?? `[image: ${esc(n.alt || n.path)}]`;
    }
  }).join("");
}
function blk(b: Block, img: (path: string, alt: string) => string | undefined): string {
  switch (b.t) {
    case "p": return `<p>${inl(b.c, img)}</p>`;
    case "h": return `<h${b.n + 1}>${inl(b.c, img)}</h${b.n + 1}>`;
    case "code": return `<pre><code>${esc(b.text)}</code></pre>`;
    case "hr": return "<hr>";
    case "quote": return `<blockquote>${b.c.map((x) => blk(x, img)).join("")}</blockquote>`;
    case "list": { const items = b.items.map((it) => `<li>${it.map((x) => blk(x, img)).join("")}</li>`).join(""); return b.ordered ? `<ol start="${b.start}">${items}</ol>` : `<ul>${items}</ul>`; }
    case "table": return `<table><thead><tr>${b.head.map((c) => `<th>${inl(c, img)}</th>`).join("")}</tr></thead><tbody>${b.rows.map((r) => `<tr>${r.map((c) => `<td>${inl(c, img)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  }
}
/** Renders Markdown to HTML from the parsed tree: every text is escaped, links are only http(s)/mailto, images only through `img`. */
export function markdownToHtml(md: string, img: (path: string, alt: string) => string | undefined): string {
  return parseMarkdown(md).map((b) => blk(b, img)).join("\n");
}

// ---------------------------------------------------------------- a minimal .zip (stored, no compression: images are already compressed)
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export function crc32(bytes: Uint8Array) { let c = 0xffffffff; for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

export function zip(entries: { path: string; bytes: Uint8Array }[], when = new Date()): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = ((Math.max(1980, when.getFullYear()) - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const locals: Uint8Array[] = [], centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.path), crc = crc32(e.bytes), size = e.bytes.length;
    const local = new Uint8Array(30 + name.length), lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true); lv.setUint16(8, 0, true);
    lv.setUint16(10, time, true); lv.setUint16(12, date, true); lv.setUint32(14, crc, true); lv.setUint32(18, size, true); lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true); lv.setUint16(28, 0, true); local.set(name, 30);
    const central = new Uint8Array(46 + name.length), cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true); cv.setUint16(14, date, true); cv.setUint32(16, crc, true); cv.setUint32(20, size, true); cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true); cv.setUint32(42, offset, true); central.set(name, 46);
    locals.push(local, e.bytes); centrals.push(central);
    offset += local.length + size;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true); ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true);
  const out = new Uint8Array(new ArrayBuffer(offset + centralSize + 22));
  let at = 0;
  for (const part of [...locals, ...centrals, end]) { out.set(part, at); at += part.length; }
  return out;
}

/** The .zip of a report: the Markdown with images/ next to it, and the patch as a file you can `git apply`. */
export function reportZip(report: Report, diff: string): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const root = report.fileName;
  return zip([
    { path: `${root}/${root}.md`, bytes: enc.encode(report.markdown) },
    ...report.files.map((f) => ({ path: `${root}/${f.path}`, bytes: f.bytes })),
    ...(diff ? [{ path: `${root}/${root}.patch`, bytes: enc.encode(diff.endsWith("\n") ? diff : diff + "\n") }] : []),
  ]);
}
