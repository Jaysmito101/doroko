import type { Line } from "../../shared/diffparse.ts";
import { VISUAL_MARKER, WIDGET_LIMITS } from "../../shared/widget.ts";
import { relative } from "./activity.ts";
import { FILE_SCHEME, filePath } from "./markdown.ts";

type Note = { title: string; why: string };
type Trace = Note & { line: number; end?: number; state?: string };
type Patch = Note & { file: string; header: string; lines: Line[]; adds: number; dels: number };
type Field = { name: string; type: string; why: string; example?: string; usedBy?: string };
type Edge = { from: number; to: number; label?: string };
export type Guide = { summary?: string; ref?: string } & (
  | { kind: "function"; lines: string[]; startLine: number; items: Trace[] }
  | { kind: "patch"; items: Patch[] }
  | { kind: "struct"; items: Field[] }
  | { kind: "flow"; items: (Note & { ref?: string })[]; edges: Edge[] }
);

// Only recognize the exact visualPage envelope used by code.* in both new
// and saved replies. Decode the two JSON strings without evaluating any HTML.
const prefix = VISUAL_MARKER + "Update the Doroko dashboard to view this visual.</div><script>dorokoCode(JSON.parse(";
const suffix = "))</script>";
const str = (s: unknown) => typeof s === "string";
const optional = (s: unknown) => s === undefined || str(s);
const index = (n: number, max: number) => Number.isSafeInteger(n) && n >= 1 && n <= max;
const single = (s: string) => str(s) && !s.includes("\n");
const validLine = (l: Line) => l && ["ctx", "add", "del", "meta"].includes(l.kind) && single(l.text)
  && (l.o === undefined || Number.isSafeInteger(l.o)) && (l.n === undefined || Number.isSafeInteger(l.n))
  && (l.hl === undefined || (Array.isArray(l.hl) && l.hl.length === 2 && l.hl.every(Number.isSafeInteger)
    && l.hl[0] >= 0 && l.hl[0] <= l.hl[1] && l.hl[1] <= l.text.length));

export function readGuide(html: string): Guide | null {
  if (html.length > WIDGET_LIMITS.html || !html.startsWith(prefix) || !html.endsWith(suffix)) return null;
  try {
    const encoded = JSON.parse(html.slice(prefix.length, -suffix.length));
    if (typeof encoded !== "string") return null;
    const spec: Guide = JSON.parse(encoded);
    if (!spec || !optional(spec.summary) || !optional(spec.ref) || !Array.isArray(spec.items) ||
        !index(spec.items.length, 64) || !spec.items.every(i => i && str(i.why))) return null;
    switch (spec.kind) {
      case "function":
        if (Array.isArray(spec.lines) && index(spec.lines.length, 240) && spec.lines.every(single)
          && index(spec.startLine, 100_000_000) && spec.items.every(i => str(i.title) && optional(i.state)
            && index(i.line, spec.lines.length) && (i.end === undefined || (index(i.end, spec.lines.length) && i.end >= i.line)))) return spec;
        break;
      case "patch":
        if (spec.items.every(i => str(i.title) && str(i.file) && str(i.header) && Number.isInteger(i.adds)
          && Number.isInteger(i.dels) && Array.isArray(i.lines) && i.lines.length && i.lines.every(validLine))) return spec;
        break;
      case "struct":
        if (spec.items.every(i => str(i.name) && str(i.type) && optional(i.example) && optional(i.usedBy))) return spec;
        break;
      case "flow":
        if (spec.items.length <= 24 && spec.items.every(i => str(i.title) && optional(i.ref))
          && Array.isArray(spec.edges) && spec.edges.length <= 48 && spec.edges.every(e => e && optional(e.label)
            && index(e.from, spec.items.length) && index(e.to, spec.items.length))) return spec;
    }
  } catch { /* Unrecognized pages stay inside the sandbox. */ }
  return null;
}

export function guideLocation(ref: string, root?: string) {
  const suffix = /(?::|#L)(\d+)(?::\d+)?$/;
  const path = relative(ref, root).replace(/^\.\//, "").replace(suffix, "");
  const line = Number(suffix.exec(ref)?.[1]) || undefined;
  const file = /\.[\w+-]+$/.test(path) ? filePath(FILE_SCHEME + path) : null;
  return { file, line };
}
