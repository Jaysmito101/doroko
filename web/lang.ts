import { syntaxHighlighting, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import { classHighlighter } from "@lezer/highlight";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { cpp } from "@codemirror/lang-cpp";
import { yaml } from "@codemirror/lang-yaml";
import { xml } from "@codemirror/lang-xml";
import { sql } from "@codemirror/lang-sql";
import { java } from "@codemirror/lang-java";
import { go } from "@codemirror/lang-go";
import { php } from "@codemirror/lang-php";
import { rpc } from "./api.ts";

export function languageForFile(file: string): { name: string; badge: string; extension: Extension } {
  const base = (file.split("/").pop() ?? file).toLowerCase();
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : "";
  if (["ts", "tsx", "mts", "cts"].includes(ext)) {
    return { name: ext === "tsx" ? "TSX" : "TypeScript", badge: ext.toUpperCase(), extension: javascript({ jsx: ext.endsWith("x"), typescript: true }) };
  }
  if (["js", "jsx", "mjs", "cjs"].includes(ext)) {
    return { name: ext === "jsx" ? "JSX" : "JavaScript", badge: ext.toUpperCase(), extension: javascript({ jsx: ext.endsWith("x"), typescript: false }) };
  }
  if (ext === "json" || ext === "jsonc" || base === ".prettierrc" || base === ".eslintrc") {
    return { name: "JSON", badge: "JSON", extension: json() };
  }
  if (["html", "htm", "svelte", "vue"].includes(ext)) return { name: "HTML", badge: ext.toUpperCase(), extension: html() };
  if (["css", "scss", "less"].includes(ext)) return { name: "CSS", badge: ext.toUpperCase(), extension: css() };
  if (["md", "markdown", "mdx"].includes(ext)) return { name: "Markdown", badge: "MD", extension: markdown() };
  if (ext === "py" || ext === "pyi") return { name: "Python", badge: "PY", extension: python() };
  if (ext === "rs") return { name: "Rust", badge: "RS", extension: rust() };
  if (["c", "h", "cc", "hh", "cpp", "hpp", "cxx", "hxx", "mm"].includes(ext)) return { name: "C / C++", badge: ext.toUpperCase(), extension: cpp() };
  if (["yaml", "yml"].includes(ext)) return { name: "YAML", badge: "YML", extension: yaml() };
  if (["xml", "svg", "plist"].includes(ext)) return { name: "XML", badge: ext.toUpperCase(), extension: xml() };
  if (["sql", "mysql", "pgsql"].includes(ext)) return { name: "SQL", badge: "SQL", extension: sql() };
  if (ext === "java") return { name: "Java", badge: "JAVA", extension: java() };
  if (ext === "go") return { name: "Go", badge: "GO", extension: go() };
  if (ext === "php") return { name: "PHP", badge: "PHP", extension: php() };
  return { name: "Plain text", badge: ext ? ext.slice(0, 4).toUpperCase() : "TXT", extension: [] };
}

/** Static class-based syntax highlighting (.tok-* in styles/codemirror.css); avoids CSP-blocked runtime <style> tags. */
export const dorokoHighlight = syntaxHighlighting(classHighlighter);

export type IdeSymbol = { kind: "heading" | "function" | "class" | "interface" | "type" | "key"; name: string; line: number; depth: number };

const DEF_MAP: Record<string, IdeSymbol["kind"]> = {
  FunctionDeclaration: "function", FunctionDefinition: "function", FunctionItem: "function", MethodDeclaration: "function", MethodDefinition: "function",
  ClassDeclaration: "class", ClassDefinition: "class", StructItem: "class", StructSpecifier: "class", EnumDeclaration: "type", EnumItem: "type",
  InterfaceDeclaration: "interface", TraitItem: "interface", TypeAliasDeclaration: "type", TypeDeclaration: "type", TypeSpec: "type",
  ATXHeading1: "heading", ATXHeading2: "heading", ATXHeading3: "heading", ATXHeading4: "heading", SetextHeading1: "heading", SetextHeading2: "heading",
  Property: "key", BlockMappingPair: "key",
};

/** Extract outline symbols from CodeMirror's Lezer syntax tree. */
export function extractSymbols(state: EditorState, limit = 150): IdeSymbol[] {
  const out: IdeSymbol[] = [];
  const doc = state.doc;
  const tree = syntaxTree(state);
  const seen = new Set<string>();
  const cur = tree.cursor();
  const push = (kind: IdeSymbol["kind"], name: string, from: number, depth: number) => {
    const clean = name.replace(/^#+\s*/, "").replace(/["']/g, "").trim().slice(0, 80);
    if (!clean) return;
    const line = doc.lineAt(from).number;
    const k = `${line}:${clean}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ kind, name: clean, line, depth });
  };

  let depth = 0;
  const walk = () => {
    if (out.length >= limit) return;
    const typeName = cur.name;
    const kind = DEF_MAP[typeName];
    if (kind === "heading") {
      const m = /^ATXHeading(\d)/.exec(typeName);
      const hDepth = m ? Number(m[1]) - 1 : 0;
      push("heading", doc.sliceString(cur.from, Math.min(cur.to, cur.from + 120)).split("\n")[0] ?? "", cur.from, hDepth);
    } else if (kind === "key" && depth <= 2) {
      const text = doc.sliceString(cur.from, Math.min(cur.to, cur.from + 80)).split(":")[0]?.trim() ?? "";
      if (text && !text.includes("\n")) push("key", text, cur.from, Math.max(0, depth - 1));
    } else if (kind && kind !== "key") {
      // Find first identifier child inside the declaration
      const firstLine = doc.sliceString(cur.from, Math.min(cur.to, cur.from + 140)).split("\n")[0] ?? "";
      let foundName = "";
      if (cur.firstChild()) {
        do {
          if (/Definition|Name|Identifier/.test(cur.name) && cur.name !== "TypeDefinition") {
            foundName = doc.sliceString(cur.from, Math.min(cur.to, cur.from + 80));
            break;
          }
        } while (cur.nextSibling());
        cur.parent();
      }
      if (!foundName) {
        const m = /\b(?:function|class|interface|type|enum|def|fn|func|struct|trait)\s+([A-Za-z_$][\w$]*)/.exec(firstLine);
        foundName = m?.[1] ?? "";
      }
      if (foundName) push(kind, foundName, cur.from, Math.min(2, depth));
    }

    if (cur.firstChild()) {
      const container = kind === "class" || kind === "interface" || typeName === "ClassBody" || typeName === "ObjectExpression" || typeName === "BlockMapping";
      if (container) depth++;
      do { walk(); } while (out.length < limit && cur.nextSibling());
      if (container) depth--;
      cur.parent();
    }
  };
  walk();
  return out;
}

function randomHex16() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function toBase64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Save a workspace file via direct RPC (<= 8 KiB) or chunked upload (up to 2 MiB). */
export async function saveWorkspaceFile(
  devId: string,
  wsId: string,
  path: string,
  content: string | Uint8Array,
  opts: { createOnly?: boolean; expectedMtime?: number; force?: boolean } = {},
): Promise<{ path: string; size: number; mtimeMs: number }> {
  if (typeof content === "string" && content.length <= 8192) {
    return rpc<{ path: string; size: number; mtimeMs: number }>(devId, "fs.write", { ws: wsId, path, content, ...opts });
  }
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  if (bytes.length > 2 * 1024 * 1024) throw new Error("Files up to 2 MiB can be edited here");
  const encoded = toBase64(bytes);
  const chunkSize = 12 * 1024;
  const parts = Array.from({ length: Math.ceil(encoded.length / chunkSize) }, (_, i) => encoded.slice(i * chunkSize, (i + 1) * chunkSize));
  const upload = randomHex16();
  let next = 0;
  const worker = async () => {
    while (next < parts.length) {
      const seq = next++;
      await rpc(devId, "fs.write.upload", { ws: wsId, upload, seq, total: parts.length, data: parts[seq] });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, parts.length) }, worker));
  return rpc<{ path: string; size: number; mtimeMs: number }>(devId, "fs.write", { ws: wsId, path, upload, ...opts });
}
