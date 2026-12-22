// Structured questions an agent asks the person through the bridge (beyond a plain question): a form, a plan to sign off, a review of its
// changes, and a secret. Shared by the daemon (which validates what the agent sends and what the person answers) and the dashboard (which
// renders the cards and checks an answer before sending it). Everything here is plain data; nothing is ever rendered as HTML.

export type AskKind = "form" | "plan" | "review" | "secret";

export type FormFieldType = "text" | "textarea" | "number" | "choice" | "multi" | "checkbox";
export type FormField = {
  name: string; label: string; type: FormFieldType;
  options?: string[]; required?: boolean; placeholder?: string; help?: string;
  default?: string | number | boolean | string[];
};
export type FormValue = string | number | boolean | string[];

/** A comment on a plan: anchored to one of its paragraphs or list items (by index and a short quote of it), or general when absent. */
export type PlanComment = { block?: number; quote?: string; text: string };
export type PlanAnswer = { decision: "approve" | "changes"; note?: string; comments: PlanComment[] };

/** A comment on a line of the diff; `side` says whether the line number is in the old file (before) or the new one (after). */
export type ReviewComment = { file: string; line: number; side: "before" | "after"; text: string };
export type ReviewAnswer = { decision: "approve" | "changes"; note?: string; comments: ReviewComment[] };

export const ASK_LIMITS = {
  fields: 12, fieldName: 40, label: 200, help: 300, placeholder: 120, fieldOptions: 20, fieldOption: 100, fieldValue: 2000,
  title: 120, plan: 30_000, diff: 100_000, comments: 40, comment: 2000, quote: 200, note: 4000,
  /** A structured answer, as JSON (it must fit one dashboard request). */
  answer: 12_000,
  secretName: 64, secretValue: 8000,
} as const;
const L = ASK_LIMITS;

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Where a secret may be written: an env file (`.env`, `.env.local`, ...) in some folder of the workspace. */
export const SECRET_FILE = /^(?:[A-Za-z0-9._-]+\/){0,8}\.env(?:\.[A-Za-z0-9_-]{1,30})?$/;
const CTRL = /[\x00-\x1f\x7f]/;
const CTRL_ML = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const TYPES: FormFieldType[] = ["text", "textarea", "number", "choice", "multi", "checkbox"];

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const oneLine = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const s = v.replace(/\s+/g, " ").trim();
  return s && s.length <= max && !CTRL.test(s) ? s : null;
};
const multiLine = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const s = v.replace(/\r\n?/g, "\n").trim();
  return s && s.length <= max && !CTRL_ML.test(s) ? s : null;
};

/** The form an agent described, checked and normalised; throws a message the agent can act on. */
export function parseFormFields(raw: unknown): FormField[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error(`"fields" must be a list of 1 to ${L.fields} fields`);
  if (raw.length > L.fields) throw new Error(`a form has at most ${L.fields} fields`);
  const seen = new Set<string>();
  return raw.map((f, i) => {
    const at = `fields[${i}]`;
    if (!isObj(f)) throw new Error(`${at} must be an object`);
    if (typeof f.name !== "string" || !NAME.test(f.name)) throw new Error(`${at}.name must be a simple identifier (letters, digits, _)`);
    if (seen.has(f.name)) throw new Error(`${at}.name "${f.name}" is used twice`);
    seen.add(f.name);
    const type = (f.type ?? "text") as FormFieldType;
    if (!TYPES.includes(type)) throw new Error(`${at}.type must be one of: ${TYPES.join(", ")}`);
    const label = oneLine(f.label ?? f.name, L.label);
    if (!label) throw new Error(`${at}.label must be 1 to ${L.label} characters`);
    const out: FormField = { name: f.name, label, type };
    if (type === "choice" || type === "multi") {
      if (!Array.isArray(f.options) || !f.options.length || f.options.length > L.fieldOptions) throw new Error(`${at}.options must list 1 to ${L.fieldOptions} choices`);
      const opts = [...new Set(f.options.map((o, k) => { const s = oneLine(o, L.fieldOption); if (!s) throw new Error(`${at}.options[${k}] must be 1 to ${L.fieldOption} characters`); return s; }))];
      out.options = opts;
    }
    if (f.required === true && type !== "checkbox") out.required = true;
    if (f.placeholder !== undefined) { const p = oneLine(f.placeholder, L.placeholder); if (p) out.placeholder = p; }
    if (f.help !== undefined) { const h = oneLine(f.help, L.help); if (h) out.help = h; }
    if (f.default !== undefined) {
      try { const d = fieldValue(out, f.default, false); if (d !== undefined) out.default = d; }
      catch (e) { throw new Error(`${at}.default: ${(e as Error).message}`); }
    }
    return out;
  });
}

/** One field's value, checked against the field; undefined when empty. */
function fieldValue(f: FormField, v: unknown, enforceRequired: boolean): FormValue | undefined {
  const empty = v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length);
  if (empty) {
    if (enforceRequired && f.required) throw new Error(`"${f.label}" is required`);
    return f.type === "checkbox" ? false : undefined;
  }
  switch (f.type) {
    case "text": { const s = oneLine(v, L.fieldValue); if (!s) throw new Error(`"${f.label}" must be one line of at most ${L.fieldValue} characters`); return s; }
    case "textarea": { const s = multiLine(v, L.fieldValue); if (!s) throw new Error(`"${f.label}" must be at most ${L.fieldValue} characters`); return s; }
    case "number": {
      const n = typeof v === "string" && v.trim() ? Number(v) : v;
      if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`"${f.label}" must be a number`);
      return n;
    }
    case "checkbox": if (typeof v !== "boolean") throw new Error(`"${f.label}" must be true or false`); return v;
    case "choice": if (typeof v !== "string" || !f.options!.includes(v)) throw new Error(`"${f.label}" must be one of the choices`); return v;
    case "multi": {
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !f.options!.includes(x))) throw new Error(`"${f.label}" must be some of the choices`);
      return [...new Set(v as string[])];
    }
  }
}

/** The person's answers to a form (JSON text), checked and normalised: every field present (missing optional ones as null). */
export function parseFormAnswer(fields: FormField[], json: string): Record<string, FormValue | null> {
  const raw = parseJson(json);
  const out: Record<string, FormValue | null> = {};
  for (const f of fields) out[f.name] = fieldValue(f, raw[f.name], true) ?? null;
  return out;
}

export function parsePlanAnswer(json: string, blocks?: number): PlanAnswer {
  const raw = parseJson(json);
  const decision = decisionOf(raw.decision);
  const comments = listOf(raw.comments).map((c, i): PlanComment => {
    if (!isObj(c)) throw new Error(`comment ${i + 1} is malformed`);
    const text = multiLine(c.text, L.comment);
    if (!text) throw new Error(`comment ${i + 1} must be 1 to ${L.comment} characters`);
    const out: PlanComment = { text };
    if (c.block !== undefined) {
      if (!Number.isInteger(c.block) || (c.block as number) < 0 || (blocks !== undefined && (c.block as number) >= blocks)) throw new Error(`comment ${i + 1} points at a part of the plan that does not exist`);
      out.block = c.block as number;
      const q = oneLine(c.quote, 1000);
      if (q) out.quote = q.length > L.quote ? q.slice(0, L.quote - 1) + "…" : q;
    }
    return out;
  });
  return { decision, ...noteOf(raw.note), comments };
}

export function parseReviewAnswer(json: string, files?: Set<string>): ReviewAnswer {
  const raw = parseJson(json);
  const decision = decisionOf(raw.decision);
  const comments = listOf(raw.comments).map((c, i): ReviewComment => {
    if (!isObj(c)) throw new Error(`comment ${i + 1} is malformed`);
    const text = multiLine(c.text, L.comment);
    if (!text) throw new Error(`comment ${i + 1} must be 1 to ${L.comment} characters`);
    if (typeof c.file !== "string" || !c.file || c.file.length > 500 || CTRL.test(c.file) || (files && !files.has(c.file))) throw new Error(`comment ${i + 1} is on a file that is not in this review`);
    if (!Number.isInteger(c.line) || (c.line as number) < 1 || (c.line as number) > 10_000_000) throw new Error(`comment ${i + 1} has no valid line`);
    if (c.side !== "before" && c.side !== "after") throw new Error(`comment ${i + 1} has no valid side`);
    return { file: c.file, line: c.line as number, side: c.side, text };
  });
  return { decision, ...noteOf(raw.note), comments };
}

function parseJson(json: string): Record<string, unknown> {
  if (json.length > L.answer) throw new Error("the answer is too long");
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { throw new Error("the answer is not valid JSON"); }
  if (!isObj(raw)) throw new Error("the answer must be a JSON object");
  return raw;
}
const decisionOf = (v: unknown) => { if (v !== "approve" && v !== "changes") throw new Error('the decision must be "approve" or "changes"'); return v; };
const listOf = (v: unknown): unknown[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error("comments must be a list");
  if (v.length > L.comments) throw new Error(`at most ${L.comments} comments`);
  return v;
};
const noteOf = (v: unknown): { note?: string } => {
  if (v === undefined || v === null || v === "") return {};
  const s = multiLine(v, L.note);
  if (!s) throw new Error(`the note must be at most ${L.note} characters`);
  return { note: s };
};

/** Plan sections a comment can point at: its top-level paragraphs, headings, list items, code blocks and tables, in order. */
export function planSections(markdown: string): string[] {
  const out: string[] = [];
  let cur: string[] = [], fence = false;
  const flush = () => { const t = cur.join("\n").trim(); if (t) out.push(t); cur = []; };
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { if (!fence) flush(); cur.push(line); fence = !fence; if (!fence) flush(); continue; }
    if (fence) { cur.push(line); continue; }
    if (!line.trim()) { flush(); continue; }
    if (/^#{1,6}\s/.test(line)) { flush(); out.push(line.trim()); continue; }
    if (/^\s{0,3}([-*+]|\d{1,3}[.)])\s+/.test(line)) { flush(); cur.push(line); continue; }
    if (/^\s*\|/.test(line) && cur.length && !/^\s*\|/.test(cur[cur.length - 1]!)) flush();
    cur.push(line);
  }
  flush();
  return out;
}

/** An answer, as words for the agent (the next message when the reply that asked has ended, and a summary next to the data otherwise). */
export function describeAnswer(kind: AskKind, title: string, answer: unknown): string {
  const q = (s: string) => s.split("\n").map((l) => "> " + l).join("\n");
  if (kind === "form") {
    const a = answer as Record<string, FormValue | null>;
    return `The person filled in the form "${title}":\n` + Object.entries(a).map(([k, v]) => `- ${k}: ${v === null ? "(left empty)" : JSON.stringify(v)}`).join("\n");
  }
  if (kind === "plan" || kind === "review") {
    const a = answer as PlanAnswer | ReviewAnswer;
    const what = kind === "plan" ? `your plan "${title}"` : `your changes ("${title}")`;
    const lines = [a.decision === "approve" ? `The person approved ${what}${a.comments.length ? " with comments" : ""}.` : `The person asked for changes to ${what}.`];
    if (a.note) lines.push("", "Their note:", q(a.note));
    if (a.comments.length) {
      lines.push("", "Comments:");
      for (const c of a.comments) {
        if (kind === "review") { const r = c as ReviewComment; lines.push(`- ${r.file} line ${r.line} (${r.side === "before" ? "old version" : "new version"}):`, q(r.text)); }
        else { const p = c as PlanComment; lines.push(p.quote !== undefined ? `- On "${p.quote}":` : "- General:", q(p.text)); }
      }
    }
    if (kind === "plan") lines.push("", a.decision === "approve" ? "Go ahead with the plan, taking any comments into account." : "Revise the plan (or the work) as asked; propose it again if the changes are large.");
    else lines.push("", a.decision === "approve" ? "Address any comments; otherwise the changes are accepted." : "Make the requested changes.");
    return lines.join("\n");
  }
  return String(answer);
}

/** A line for an env file: quoted when it has to be, so the value comes back exactly as entered. */
export function envLine(name: string, value: string): string {
  return `${name}=${/^[A-Za-z0-9_./:@+,-]*$/.test(value) ? value : `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$")}"`}`;
}

/** An env file with `name` set to `value`: the existing line replaced (once; repeats removed), or added at the end. */
export function upsertEnv(text: string, name: string, value: string): string {
  const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
  const lines = text ? text.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  let done = false;
  const out: string[] = [];
  for (const l of lines) {
    if (re.test(l)) { if (!done) { out.push(envLine(name, value)); done = true; } continue; }
    out.push(l);
  }
  if (!done) out.push(envLine(name, value));
  return out.join("\n") + "\n";
}

export function validSecretValue(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 && v.length <= L.secretValue && !CTRL.test(v) ? v : null;
}

/**
 * A structured answer (JSON text from the dashboard) to a form, plan or review, checked against what was asked. Answers the normalised
 * JSON to store and the value to give the agent.
 */
export function checkStructured(a: { kind?: AskKind; fields?: FormField[]; markdown?: string; files?: string[] }, text: string): { json: string; value: unknown } {
  const value = a.kind === "form" ? parseFormAnswer(a.fields ?? [], text)
    : a.kind === "plan" ? parsePlanAnswer(text, planSections(a.markdown ?? "").length)
    : a.kind === "review" ? parseReviewAnswer(text, new Set(a.files ?? []))
    : (() => { throw new Error("this card takes a different kind of answer"); })();
  return { json: JSON.stringify(value), value };
}
