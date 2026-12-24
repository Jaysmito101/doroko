import { bad, type Field } from "./types.ts";

/**
 * Inputs: one declaration (Field[]) gives validation, the MCP JSON schema and the docs, so what an agent reads is what is enforced.
 */

const CTRL_LINE = /[\x00-\x1f\x7f]/g;
const CTRL_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const HEX16 = /^[0-9a-f]{16}$/;
const snake = (n: string) => n.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());

/** Validate and normalize `raw` against `fields`. Unknown keys are ignored; camelCase or snake_case names are accepted. */
export function parseInput(fields: Field[] = [], raw: Record<string, unknown>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const f of fields) {
    let v = raw[f.name] ?? raw[snake(f.name)];
    if (v === undefined || v === null || v === "") {
      if (f.required) throw bad(`"${f.name}" is required`);
      continue;
    }
    switch (f.type) {
      case "string": case "text": {
        if (typeof v !== "string") throw bad(`"${f.name}" must be a string`);
        let s = v.replace(f.type === "string" ? CTRL_LINE : CTRL_TEXT, f.type === "string" ? " " : "");
        if (f.type === "string") s = s.trim().replace(/\s+/g, " ");
        else s = f.preserveWhitespace ? s.replace(/\r\n?/g, "\n") : s.trim();
        if (f.max && s.length > f.max) throw bad(`"${f.name}" is longer than ${f.max} characters`);
        if (!s.trim()) { if (f.required) throw bad(`"${f.name}" is required`); continue; }
        out[f.name] = s; break;
      }
      case "number": case "integer": {
        const n = typeof v === "string" && v.trim() ? Number(v) : v;
        if (typeof n !== "number" || !Number.isFinite(n) || (f.type === "integer" && !Number.isInteger(n))) throw bad(`"${f.name}" must be a${f.type === "integer" ? "n integer" : " number"}`);
        if ((f.min !== undefined && n < f.min) || (f.maxValue !== undefined && n > f.maxValue)) throw bad(`"${f.name}" must be from ${f.min ?? "-∞"} to ${f.maxValue ?? "∞"}`);
        out[f.name] = n; break;
      }
      case "boolean": {
        if (v === "true") v = true; else if (v === "false") v = false;
        if (typeof v !== "boolean") throw bad(`"${f.name}" must be true or false`);
        out[f.name] = v; break;
      }
      case "string[]": {
        if (!Array.isArray(v)) throw bad(`"${f.name}" must be a list of strings`);
        if (v.length > 100) throw bad(`"${f.name}" has too many items`);
        const items = [...new Set(v.map((x, i) => {
          if (typeof x !== "string") throw bad(`"${f.name}[${i}]" must be a string`);
          const s = x.replace(CTRL_LINE, " ").trim();
          if (!s || (f.max && s.length > f.max)) throw bad(`"${f.name}[${i}]" must be 1 to ${f.max ?? "any number of"} characters`);
          return s;
        }))];
        if (f.maxItems && items.length > f.maxItems) throw bad(`"${f.name}" can have at most ${f.maxItems} items`);
        out[f.name] = items; break;
      }
      case "enum": {
        if (typeof v !== "string" || !f.values?.includes(v)) throw bad(`"${f.name}" must be one of: ${f.values?.join(", ")}`);
        out[f.name] = v; break;
      }
      case "id": {
        if (typeof v !== "string" || !HEX16.test(v)) throw bad(`"${f.name}" must be a 16-character id`);
        out[f.name] = v; break;
      }
      case "object": {
        if (typeof v !== "object" || Array.isArray(v)) throw bad(`"${f.name}" must be a JSON object`);
        out[f.name] = v; break;
      }
      case "object[]": {
        if (!Array.isArray(v) || v.some((x) => !x || typeof x !== "object" || Array.isArray(x))) throw bad(`"${f.name}" must be a list of JSON objects`);
        if (f.maxItems && v.length > f.maxItems) throw bad(`"${f.name}" can have at most ${f.maxItems} items`);
        out[f.name] = v; break;
      }
    }
  }
  return out;
}

/** JSON schema for an MCP client (path/query details do not matter there: everything is an argument). */
export function schema(fields: Field[] = []) {
  const prop = (f: Field): Record<string, unknown> => {
    const base = { description: f.desc };
    switch (f.type) {
      case "string": case "text": return { type: "string", ...(f.max ? { maxLength: f.max } : {}), ...base };
      case "id": return { type: "string", pattern: "^[0-9a-f]{16}$", ...base };
      case "number": case "integer": return { type: f.type, ...(f.min !== undefined ? { minimum: f.min } : {}), ...(f.maxValue !== undefined ? { maximum: f.maxValue } : {}), ...base };
      case "boolean": return { type: "boolean", ...base };
      case "string[]": return { type: "array", items: { type: "string", ...(f.max ? { maxLength: f.max } : {}) }, ...(f.maxItems ? { maxItems: f.maxItems } : {}), ...base };
      case "enum": return { type: "string", enum: f.values, ...base };
      case "object": return { type: "object", ...base };
      case "object[]": return { type: "array", items: { type: "object" }, ...(f.maxItems ? { maxItems: f.maxItems } : {}), ...base };
    }
  };
  return { type: "object", properties: Object.fromEntries(fields.map((f) => [f.name, prop(f)])), required: fields.filter((f) => f.required).map((f) => f.name) };
}

/** One line per input for a skill: name, type, required, limits, description. */
export function describe(f: Field): string {
  const t = f.type === "enum" ? f.values!.map((v) => `"${v}"`).join(" | ") : f.type === "text" ? "string" : f.type;
  const limits = [
    f.max ? `max ${f.max} chars${f.type === "string[]" ? " each" : ""}` : "",
    f.maxItems ? `max ${f.maxItems} items` : "",
    f.min !== undefined || f.maxValue !== undefined ? `${f.min ?? "…"} to ${f.maxValue ?? "…"}` : "",
    f.in === "path" ? "in the path" : f.in === "query" ? "query string" : "",
  ].filter(Boolean).join(", ");
  return `- \`${f.name}\` (${t}${f.required ? ", required" : ""}${limits ? `; ${limits}` : ""}): ${f.desc}`;
}
