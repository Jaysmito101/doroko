import { useMemo, useState } from "preact/hooks";
import { toast } from "../api.ts";
import { Button, Segmented, Sheet } from "../ui.tsx";
import { renderTokens } from "./highlight.tsx";
import { Markdown } from "./Markdown.tsx";
import { syntax, useGrammar } from "./syntax.ts";

export const MAX_LINES = 5000;
const MD_MAX = 500_000;

/** Lines of a file with their numbers and colours: at most MAX_LINES. */
export function CodeLines({ lines, name, line }: { lines: string[]; name: string; line?: number }) {
  const ready = useGrammar(name), rows = useMemo(() => syntax(lines.slice(0, MAX_LINES).join("\n"), name), [lines, name, ready]);
  return <pre class="peek-code">{rows.map((row, i) => (
    <div key={i} data-n={i + 1} class={"pk-l" + (line === i + 1 ? " hit" : "")}><span class="pk-n" aria-hidden="true">{i + 1}</span><span>{renderTokens(row)}</span></div>
  ))}</pre>;
}

/** What a sent file is read as; null for one that is not text (pdf, docx). */
export const readAs = (name: string): "markdown" | "text" | "code" | null =>
  /\.(pdf|docx)$/i.test(name) ? null : /\.(md|markdown|mdx)$/i.test(name) ? "markdown" : /\.(txt|log)$/i.test(name) || !name.includes(".") ? "text" : "code";

/** A text file an agent sent, open to read: Markdown as a page (or its source), code with colours, plain text wrapped. Only ever shown as text. */
export function TextSheet({ name, text, url, onClose }: { name: string; text: string; url: string; onClose: () => void }) {
  const kind = readAs(name), page = kind === "markdown" && text.length <= MD_MAX;
  const [view, setView] = useState<"page" | "source">(page ? "page" : "source");
  const lines = useMemo(() => text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n"), [text]);
  const copy = () => void navigator.clipboard.writeText(text).then(() => toast("Copied"), () => toast("Could not copy it", true));
  return <Sheet title={name} big onClose={onClose}>
    <div class="textview">
      <div class="textview-bar">
        {page && <Segmented label="Show" value={view} onChange={setView} options={[["page", "Read"], ["source", "Source"]]} />}
        <span class="grow" />
        <Button sm icon="copy" onClick={copy}>Copy</Button>
        <a class="btn btn-sm" href={url} download={name}>Download</a>
      </div>
      {view === "page" ? <div class="reply"><Markdown text={text} /></div>
        : kind === "text" ? <pre class="room-text">{lines.slice(0, MAX_LINES).join("\n")}</pre>
        : <div class="textview-code"><CodeLines lines={lines} name={name} /></div>}
      {view === "source" && lines.length > MAX_LINES && <p class="faint xs">Only the first {MAX_LINES} lines are shown. Download it for the rest.</p>}
    </div>
  </Sheet>;
}
