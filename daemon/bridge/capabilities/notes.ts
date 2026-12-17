import { hostname } from "node:os";
import { request } from "../../uplink.ts";
import { queryNotes, type NotesQuery } from "../../workspacenotes.ts";
import { ApiError, type Capability, type Field, type Session } from "../types.ts";
import { approve } from "./ask.ts";

/**
 * The person's notes, read in parts: an agent's prompt only names them (workspacenotes.promptContext), so it searches or reads just what it
 * needs. Other workspaces on this device are open to it; another device's notes need the person's explicit approval, asked here, once per
 * device per reply, and the read goes through the server (same account only, audited there).
 */
const ws: Field = { name: "ws", type: "string", max: 100, desc: `Workspace id or name, or "all" (default: yours here; all on another device).` };
const device: Field = { name: "device", type: "string", max: 100, desc: "Another of the person's devices, by name. Asks the person to approve first." };

async function run(s: Session, q: NotesQuery, dev: string | undefined): Promise<string> {
  if (!dev || dev.toLowerCase() === hostname().toLowerCase()) {
    try { return queryNotes(q, s.ws); } catch (e) { throw new ApiError(404, (e as Error).message); }
  }
  const ok = await approve(s, `notes:${dev.toLowerCase()}`, `Let this agent read your notes on the device "${dev}"? (for the rest of this reply)`);
  if (ok === "waiting") throw new ApiError(409, "Waiting for the person to approve: repeat the same call to keep waiting.");
  if (ok === "no") throw new ApiError(403, `The person did not allow reading notes on ${dev}. Continue without them.`);
  try { return await request<string>("notes.remote", { device: dev, query: q }); }
  catch (e) { throw new ApiError(/not connected|too old|did not answer/.test((e as Error).message) ? 503 : 400, (e as Error).message); }
}

export const notes: Capability = {
  id: "notes", base: "/notes", section: "The person's setup", title: "Notes",
  summary: "The person's workspace notes: search them or read a few lines, rather than loading them whole.",
  use: ["When a note named in your prompt looks relevant: search for the term you need, then read only around the hits."],
  avoid: ["Reading every note in full.", "Another device's notes unless the task needs them (it interrupts the person)."],
  rules: [
    "Search is plain, case-insensitive text; \"a|b\" matches either. No regular expressions.",
    "Answers are plain text, cut at 8000 characters; lines are numbered as notes.read counts them. Notes from another workspace are prefixed with its name.",
    "Notes in other workspaces on this device: ws \"all\" or a workspace name. On another device: device, after the person approves (once per device per reply; only in chat).",
    "Read only. On this device the notes are also files (one per note) you can rg; the path is in your prompt.",
  ],
  related: ["devices", "context"],
  example: { action: "notes.search", input: { query: "deploy", context: 1 } },
  actions: [
    {
      name: "list", method: "GET", path: "",
      summary: "Note ids, titles and sizes.",
      input: [ws, device],
      answer: "One line per note: id \"title\" (N lines).",
      markdown: true,
      run: (s, i) => run(s, { op: "list", ws: i.ws }, i.device),
    },
    {
      name: "search", method: "GET", path: "/search",
      summary: "Matching lines, grouped by note.",
      input: [
        { name: "query", type: "string", required: true, max: 200, desc: "Text to find; \"a|b\" for either." },
        { name: "context", type: "integer", min: 0, maxValue: 3, desc: "Lines around each hit (default 0)." },
        { name: "limit", type: "integer", min: 1, maxValue: 50, desc: "Most hits (default 20)." },
        ws, device,
      ],
      answer: "Per note: a heading line (id \"title\"), then \"line: text\".",
      markdown: true,
      run: (s, i) => run(s, { op: "search", query: i.query, context: i.context, limit: i.limit, ws: i.ws }, i.device),
    },
    {
      name: "read", method: "GET", path: "/{id}",
      summary: "A range of lines from one note.",
      input: [
        { name: "id", type: "id", required: true, in: "path", desc: "From notes.list or notes.search." },
        { name: "from", type: "integer", min: 1, maxValue: 100_000, desc: "First line (default 1)." },
        { name: "lines", type: "integer", min: 1, maxValue: 200, desc: "How many (default 60)." },
        device,
      ],
      answer: "A heading line with the range, then the lines.",
      markdown: true,
      run: (s, i) => run(s, { op: "read", id: i.id, from: i.from, lines: i.lines }, i.device),
    },
  ],
};
