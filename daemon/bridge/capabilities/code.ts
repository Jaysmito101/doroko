import { parseDiff } from "../../../shared/diffparse.ts";
import { WIDGET_LIMITS as W } from "../../../shared/widget.ts";
import { parseInput } from "../input.ts";
import { bad, type Action, type Capability, type Field } from "../types.ts";
import { visualPage } from "./visual.ts";
import { showWidget } from "./widget.ts";

const label = (name: string, max = 80, required = true): Field => ({ name, type: "string", max, required, desc: name });
const number = (name: string, maxValue: number, required = true): Field => ({ name, type: "integer", min: 1, maxValue, required, desc: name });
const source = (name: string, desc: string): Field => ({ name, type: "text", required: true, preserveWhitespace: true, max: 24000, desc });
const list = (name: string, maxItems: number, desc: string): Field => ({ name, type: "object[]", required: true, maxItems, desc });
const note = [label("title"), label("why", 500)];
const ref = label("ref", 240, false);

function items(rows: Record<string, unknown>[], fields: Field[]) {
  if (!rows.length) throw bad("supply at least one item");
  return rows.map(row => parseInput(fields, row));
}

function guide(name: string, summary: string, fields: Field[], prepare: (i: Record<string, any>) => object): Action {
  return {
    name, method: "POST", path: "/" + name, summary,
    input: [
      { ...label("title", W.title), desc: "Symbol or question shown above the guide." },
      { ...label("summary", 300, false), desc: "One sentence on the behavior or purpose." },
      ...fields,
    ],
    answer: '{"id"} of the guide in chat.',
    run(s, i) {
      const html = visualPage("dorokoCode", { kind: name, summary: i.summary, ...prepare(i) });
      return showWidget(s, { title: i.title, html });
    },
  };
}

const patch = guide("patch", "Walk through a git diff, one annotated hunk at a time.", [
  source("diff", "Plain git diff with diff --git file headers and @@ hunks. Use a focused excerpt with complete hunks."),
  list("notes", 24, "One {title,why} per hunk in diff order. Explain the visible effect, reason or edge case."),
], i => {
  const notes = items(i.notes, note);
  const files = parseDiff(i.diff);
  if (!files.length || files.some(f => f.binary || !f.hunks.length)) throw bad("include only git file sections with text hunks");
  const hunks = files.flatMap(f => f.hunks.map(h => ({ ...h, file: f.path })));
  if (hunks.length !== notes.length) throw bad("supply one note per hunk, in order (found " + hunks.length + " hunks)");
  return { items: hunks.map(({ file, header, lines }, j) => {
    const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(header);
    const adds = lines.filter(l => l.kind === "add").length, dels = lines.filter(l => l.kind === "del").length;
    const context = lines.filter(l => l.kind === "ctx").length;
    if (!m || !(adds + dels) || context + dels !== Number(m[1] ?? 1) || context + adds !== Number(m[2] ?? 1)) {
      throw bad("invalid or incomplete diff hunk " + (j + 1));
    }
    return { ...notes[j], file, header, lines, adds, dels };
  }) };
});

const struct = guide("struct", "Explore each field of a struct, class, record or interface.", [
  { ...ref, desc: "Declaration location, e.g. src/filter.rs:18." },
  list("fields", 64, "In declaration order, {name,type,why,example?,usedBy?}. Use strings. Include units, valid ranges and ownership where relevant."),
], i => ({
  ref: i.ref,
  items: items(i.fields, [label("name", 120), label("type", 180), label("why", 500), label("example", 200, false), label("usedBy", 240, false)]),
}));

const trace = guide("function", "Step through a function with highlighted source and example values.", [
  { ...ref, desc: "Source file path." },
  { ...number("startLine", 100000000, false), desc: "Original file line for the first line of source. Defaults to 1." },
  source("source", "Literal snippet including indentation, up to 240 lines."),
  list("steps", 48, "Execution order, each {title,why,line,end?,state?}. Inclusive line and end count from 1 inside the snippet, even with startLine. Optional state is a short string such as 'x = 3 → result = 9'. Repeat lines for loops."),
], i => {
  const lines = i.source.replace(/\n$/, "").split("\n");
  if (lines.length > 240) throw bad("shorten source to 240 lines");
  const steps = items(i.steps, [...note, number("line", lines.length), number("end", lines.length, false), label("state", 300, false)]);
  if (steps.some(s => s.end !== undefined && s.end < s.line)) throw bad("end must be at or after line");
  return { ref: i.ref, startLine: i.startLine ?? 1, lines, items: steps };
});

const flow = guide("flow", "Map a system or follow a request through branches, joins and loops.", [
  list("nodes", 24, "Each {title,why,ref?}. Start at node 1. Keep labels short. ref names a file, function or line."),
  { ...list("edges", 48, "Each {from,to,label?} uses 1-based node numbers. Label decisions. Omit edges for a linear flow."), required: false },
], i => {
  const nodes = items(i.nodes, [...note, ref]);
  const edges = i.edges === undefined
    ? nodes.slice(1).map((_, j) => ({ from: j + 1, to: j + 2 }))
    : items(i.edges, [number("from", nodes.length), number("to", nodes.length), label("label", 60, false)]);
  const seen = new Set([1]);
  for (const id of seen) for (const edge of edges) if (edge.from === id) seen.add(edge.to);
  if (seen.size !== nodes.length) throw bad("every node must be reachable from node 1");
  return { items: nodes, edges };
});

export const code: Capability = {
  id: "code", base: "/code", section: "Reach the person", title: "Interactive code walkthroughs",
  summary: "Show an annotated patch, field inspector, function trace or branching flowchart in chat.",
  modes: ["chat"],
  use: [
    "Read the relevant source, callers or diff first. Lead with the guide and one short takeaway. Include file references and one concrete example. Mark hypothetical values and proposed changes clearly. Omit secrets.",
    'Patch example with git diff -U1 output in diff and notes like [{title:"Reject empty frames",why:"Avoids dividing by zero when the camera disconnects."}].',
    'Struct example field {"name":"stride","type":"usize","why":"Bytes between row starts, including padding.","example":"2048","usedBy":"pixel_at(y)"}',
    'Function example {"title":"twice","source":"fn twice(x: i32) -> i32 { x * 2 }","steps":[{"title":"Double x","line":1,"why":"Returns the product.","state":"x = 3 → 6"}]}',
  ],
  avoid: ["Routine edits, simple answers or text-only requests. Use visual.show for math, algorithm animation or pixel experiments."],
  rules: [
    "Source and diff text are displayed literally. The guide does not read files, execute source or apply changes. Navigation stays local.",
    "Each guide shares the widget limit of " + W.perTurn + " per reply and " + W.html + " serialized characters per card.",
  ],
  related: ["visual", "review"],
  example: { action: "code.flow", input: {
    title: "Where does a tile come from?",
    nodes: [
      { title: "Cache hit?", why: "Look up the tile by coordinates.", ref: "loadTile()" },
      { title: "Decode", why: "Read the missing tile and cache its pixels." },
      { title: "Render", why: "Upload the pixels to the texture." },
    ],
    edges: [{ from: 1, to: 3, label: "Hit" }, { from: 1, to: 2, label: "Miss" }, { from: 2, to: 3 }],
  } },
  actions: [patch, struct, trace, flow],
};
