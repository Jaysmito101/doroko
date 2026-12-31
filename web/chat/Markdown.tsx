import { useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { toast } from "../api.ts";
import { Code } from "./highlight.tsx";
import { fenceFile } from "./syntax.ts";
import { Icon } from "../icons.tsx";
import { inApp } from "../router.ts";
import { type Block, type Inline, parseMarkdown, toMarkdown } from "./markdown.ts";

/**
 * Renders markdown as real elements (never as HTML), so nothing in a reply can inject markup. `renderImage` decides how a
 * workspace image is shown (the caller knows which device and workspace it belongs to); without it images are a plain caption.
 */
export type ImageRenderer = (path: string, alt: string) => ComponentChildren;
/** Where a link to another workspace file should go (a route); without it such links are plain text. */
export type FileHref = (path: string) => string;

export function CodeBlock({ lang, text, open }: { lang?: string; text: string; open?: boolean }) {
  const [copied, setCopied] = useState(false);
  const plain = /^(text|txt|diff|patch|log|output|console)$/i.test(lang ?? "") || text.length > 20_000; // big or non-code blocks are left alone
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { toast("Could not copy", true); }
  };
  return (
    <div class="md-code">
      <div class="md-code-head">
        <span class="faint xs">{lang || "text"}</span>
        <button type="button" class="md-copy" onClick={copy} aria-label="Copy code"><Icon name={copied ? "check" : "copy"} size={14} />{copied ? "Copied" : "Copy"}</button>
      </div>
      <pre tabIndex={0}><code>{plain ? text : <Code text={text} file={fenceFile(lang ?? "")} open={open} />}{open ? "▍" : ""}</code></pre>
    </div>
  );
}

/** Copies a table or a quote. A table also goes along as a real one, so that it lands in cells in a spreadsheet or document. */
function Copyable({ text, label, table, children }: { text: () => string; label: string; table?: boolean; children: ComponentChildren }) {
  const [copied, setCopied] = useState(false), box = useRef<HTMLDivElement>(null);
  const copy = async () => {
    try {
      const plain = text(), html = table ? box.current?.querySelector("table")?.outerHTML : undefined;
      if (html && typeof ClipboardItem === "function") await navigator.clipboard.write([new ClipboardItem({ "text/plain": new Blob([plain], { type: "text/plain" }), "text/html": new Blob([html], { type: "text/html" }) })]);
      else await navigator.clipboard.writeText(plain);
      setCopied(true); setTimeout(() => setCopied(false), 1500);
    } catch { toast("Could not copy", true); }
  };
  return <div class={"md-copybox" + (table ? " of-table" : "")} ref={box}>{children}<button type="button" class="md-copy" onClick={() => void copy()} aria-label={copied ? "Copied" : label} title={copied ? "Copied" : label}><Icon name={copied ? "check" : "copy"} size={14} /></button></div>;
}

function Inl({ nodes, img, fh }: { nodes: Inline[]; img?: ImageRenderer; fh?: FileHref }) {
  return <>{nodes.map((n, i) => {
    switch (n.t) {
      case "text": return n.s;
      case "code": return <code key={i} class="md-inline">{n.s}</code>;
      case "b": return <strong key={i}><Inl nodes={n.c} img={img} fh={fh} /></strong>;
      case "i": return <em key={i}><Inl nodes={n.c} img={img} fh={fh} /></em>;
      case "s": return <s key={i}><Inl nodes={n.c} img={img} fh={fh} /></s>;
      case "a": return <a key={i} href={n.href} target={inApp(n.href) ? undefined : "_blank"} rel="noopener noreferrer nofollow"><Inl nodes={n.c} img={img} fh={fh} /></a>;
      case "br": return <br key={i} />;
      case "file": return fh ? <a key={i} href={fh(n.path)}><Inl nodes={n.c} img={img} fh={fh} /></a> : <Inl key={i} nodes={n.c} img={img} fh={fh} />;
      case "img": return <span key={i} class="md-img">{img ? img(n.path, n.alt) : <span class="faint">[image: {n.alt || n.path}]</span>}</span>;
    }
  })}</>;
}

/** Drawn again only when it changed: a reply being written adds to its last paragraph, and the ones above it cost nothing. */
function Blk({ b, img, fh }: { b: Block; img?: ImageRenderer; fh?: FileHref }) { return useMemo(() => drawBlock(b, img, fh), [b, img, fh]); }
function drawBlock(b: Block, img?: ImageRenderer, fh?: FileHref) {
  switch (b.t) {
    case "p": return <p><Inl nodes={b.c} img={img} fh={fh} /></p>;
    case "h": { const H = (`h${b.n + 2}`) as "h3"; return <H class="md-h"><Inl nodes={b.c} img={img} fh={fh} /></H>; }
    case "code": return <CodeBlock lang={b.lang} text={b.text} open={b.open} />;
    case "hr": return <hr />;
    case "quote": return <Copyable text={() => toMarkdown(b.c)} label="Copy quote"><blockquote>{b.c.map((x, i) => <Blk key={i} b={x} img={img} fh={fh} />)}</blockquote></Copyable>;
    case "list": {
      const items = b.items.map((it, i) => <li key={i}>{it.map((x, k) => <Blk key={k} b={x} img={img} fh={fh} />)}</li>);
      return b.ordered ? <ol start={b.start}>{items}</ol> : <ul>{items}</ul>;
    }
    case "table": return (
      <Copyable table text={() => toMarkdown([b])} label="Copy table"><div class="md-table"><table>
        <thead><tr>{b.head.map((c, i) => <th key={i}><Inl nodes={c} img={img} fh={fh} /></th>)}</tr></thead>
        <tbody>{b.rows.map((r, i) => <tr key={i}>{r.map((c, k) => <td key={k}><Inl nodes={c} img={img} fh={fh} /></td>)}</tr>)}</tbody>
      </table></div></Copyable>
    );
  }
}

/** The blocks of the new text, with those that say the same as before being the very same objects. */
export const keepSame = (old: Block[], next: Block[]): Block[] => next.map((b, i) => {
  const a = old[i];
  if (!a || a.t !== b.t) return b;
  if (JSON.stringify(a) === JSON.stringify(b)) return a;
  return a.t === "list" && b.t === "list" ? { ...b, items: b.items.map((it, k) => a.items[k] ? keepSame(a.items[k]!, it) : it) } : b;
});

export function Markdown({ text, img, fileHref }: { text: string; img?: ImageRenderer; fileHref?: FileHref }) {
  const was = useRef<Block[]>([]), blocks = useMemo(() => was.current = keepSame(was.current, parseMarkdown(text)), [text]);
  return <div class="md">{blocks.map((b, i) => <Blk key={i} b={b} img={img} fh={fileHref} />)}</div>;
}
