import { VISUAL_MARKER, WIDGET_LIMITS as W } from "../../../shared/widget.ts";
import { parseInput } from "../input.ts";
import { bad, type Capability } from "../types.ts";
import { showWidget } from "./widget.ts";

function scene(input: Record<string, any>) {
  const { title, draw, duration, height, unit, timeline } = input;
  const steps = (input.steps ?? []).map((step: Record<string, unknown>, i: number) => {
    const { title, caption, bars } = parseInput([
      { name: "title", type: "string", required: true, max: 80, desc: "Step heading" },
      { name: "caption", type: "text", max: 600, desc: "Step explanation" },
      { name: "bars", type: "object", desc: "Named values" },
    ], step);
    if (bars) {
      const entries = Object.entries(bars);
      if (!entries.length || entries.length > 12 || entries.some(([k, v]) => !k.trim() || k.length > 40 || !Number.isFinite(v))) {
        throw bad(`steps[${i}].bars needs 1–12 short labels with finite numeric values`);
      }
    }
    return { ...step, title, caption, bars };
  });
  if (!draw && !steps.length) throw bad("provide steps or a draw function body");
  if (timeline === false && steps.length > 1) throw bad("multiple steps need a timeline");
  if (!draw && steps.some((s: any) => s.cells !== undefined)) {
    for (const { cells, active = [], bars } of steps) {
      if (bars || !Array.isArray(cells) || !cells.length || cells.length > 32 ||
          cells.some(x => !Number.isFinite(x) && (typeof x !== "string" || x.length > 12))) {
        throw bad("provide 1–32 numbers or short strings in cells for every step, without bars");
      }
      if (!Array.isArray(active) || active.some(j => !Number.isInteger(j) || j < 0 || j >= cells.length)) {
        throw bad("active must be an array of zero-based indices into cells");
      }
    }
  }
  if (steps.some((s: any) => s.bars)) {
    const keys = Object.keys(steps[0].bars ?? {});
    if (draw || steps.some((s: any) => !s.bars || Object.keys(s.bars).length !== keys.length || keys.some(k => !Object.hasOwn(s.bars, k)))) {
      throw bad("use the same bars labels in every step, without draw");
    }
  }
  const keys = new Set<string>();
  const controls = (input.controls ?? []).map((raw: Record<string, unknown>) => {
    const c = parseInput([
      { name: "key", type: "string", required: true, max: 32, desc: "Slider key" },
      { name: "label", type: "string", max: 60, desc: "Slider label" },
      ...["min", "max", "value", "step"].map(name => ({ name, type: "number" as const, required: name !== "step", desc: name })),
    ], raw);
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(c.key) || keys.has(c.key)) throw bad("use unique identifier keys for sliders");
    if (c.min >= c.max || c.value < c.min || c.value > c.max || (c.step !== undefined && c.step <= 0)) throw bad("slider needs min < max, a value in range and a positive step");
    keys.add(c.key);
    return c;
  });
  if (controls.length && !draw) throw bad("controls need draw to show their effect");
  return visualPage("dorokoVisual", { title, steps, controls, draw, duration, height, unit, timeline });
}

// Keep all agent input inside JSON, including source containing closing script tags.
export function visualPage(player: "dorokoVisual" | "dorokoCode", input: object) {
  const spec = JSON.stringify(input).replaceAll("<", "\\u003c");
  return VISUAL_MARKER + 'Update the Doroko dashboard to view this visual.</div><script>' + player + '(JSON.parse(' + JSON.stringify(spec) + '))</script>';
}

export const visual: Capability = {
  id: "visual", base: "/visual", section: "Reach the person", title: "Interactive explanations and animations",
  summary: "Explain with an interactive algorithm trace, function graph, pixel comparison or custom D3 scene. Includes playback, scrubbing, probes and sliders.",
  modes: ["chat"],
  use: [
    "When the person is trying to understand something, make the visual do the explaining. Start with the key idea visible while paused. Use a short caption per change, then one takeaway and one experiment in chat. Respect requests for more detail.",
    'Algorithms: trace real intermediate states. Try steps: [{title:"Compare",cells:[3,1,2],active:[0,1]},{title:"Swap",cells:[1,3,2],active:[0,1],caption:"3 moves right because it exceeds 1."}]. For graphs or spatial data draw nodes and highlight the frontier.',
    'Math: overlay curves on the same domains. Try draw: "plot(x=>x,[0,1],[0,1],1,\'input\'); plot(x=>x**v.gamma,[0,1],[0,1],2,\'output\')" with a gamma slider. Show the equation and define each symbol with units.',
    'Image processing and shaders: try draw: "pixels((x,y)=>x**v.gamma,{before:x=>x,split:v.split})" with gamma and split sliders. Use a small actual sample or label synthetic inputs and JS simulations. State the color space, sampling and edge rules where relevant.',
    'Quick walkthrough: steps: [{title:"Read",caption:"Fetch the next item."},{title:"Process",caption:"Double it."}]. For animated bars add bars: {A:3,B:7} to each step.',
    "For research, distinguish measured results from models. Keep scales fixed when comparing, mark approximations and expose a meaningful parameter or edge case. Design for a phone.",
  ],
  avoid: ["Simple answers or explicit text-only requests.", "Use widget.show for standalone forms, tables or arbitrary HTML."],
  rules: [
    "Only the sandbox runs draw (plain JS function body, no imports, HTML, external resources, network or storage). D3 v7 is preloaded. No render setup or timers needed.",
    "Each frame starts with an empty SVG. Draw deterministically from w,h (pixels), t (whole timeline 0..1), u (current step 0..1), i (zero-based), step (current object), v (slider values), data (your JSON). Use d3 and svg (D3 selection) for arbitrary SVG, axes, hierarchies, paths and events.",
    "Helpers return D3 selections: dot(x,y,r,c), line(x1,y1,x2,y2,c,width), arrow(x1,y1,x2,y2,c), rect(x,y,width,height,c), label(x,y,text,c,size,anchor). c is a CSS colour or palette number 1..6. Label defaults to centered theme text.",
    "plot(fn,[xmin,xmax],[ymin,ymax],c,name) draws axes and a curve with a shared drag or tap readout, returns {x,y} scales for overlays. Use the same domains for all curves. Return NaN for gaps.",
    "pixels(fn,{cols,rows,before,split}) paints a canvas behind the SVG with a pixel inspector. Options optional. fn(x,y,col,row) gets normalized pixel centers (0..1 from top left) and integer indices. Return grayscale or [r,g,b] in 0..1. Default 160 columns, rows follow aspect, max 512 each. Optional before is another sampler shown left of split (0..1, default 0.5). Use one pixels scene or plots per frame.",
    "Use state (persistent object) for expensive precomputation or click state, redraw() after changing it, seek(t) to jump. Keep interactions local. Only use doroko.send(value) for explicit submissions to the agent, as it can start a new message.",
    `Up to ${W.perTurn} visuals and widgets combined per reply. Generated HTML up to ${W.html} characters, data up to ${W.data}. Use widget.update with id and data to refresh a live scene.`,
  ],
  related: ["code", "widget"],
  example: {
    action: "visual.show",
    input: {
      title: "How amplitude changes a wave", duration: 6,
      steps: [{ title: "Crest", caption: "y = A sin(x). Raise amplitude A to make the peak taller. x is phase in radians." }, { title: "Trough", caption: "The trough deepens by the same amount. The period stays fixed." }],
      controls: [{ key: "A", label: "Amplitude", min: 0, max: 2, step: 0.1, value: 1 }],
      draw: "const f=x=>v.A*Math.sin(x), p=plot(f,[0,2*Math.PI],[-2,2],1,\"y\"), a=t*2*Math.PI; line(p.x(a),p.y(0),p.x(a),p.y(f(a)),2,3); dot(p.x(a),p.y(f(a)),6,2);",
    },
  },
  actions: [{
    name: "show", method: "POST", path: "", summary: "Show a visual. Supply steps, draw, or both.",
    input: [
      { name: "title", type: "string", required: true, max: W.title, desc: "The question or idea shown above the player." },
      { name: "steps", type: "object[]", maxItems: 24, desc: "Each {title,caption?,...} becomes a chapter. Without draw, use cells (1–32 short values) and active (indices to highlight) for an array trace, bars:{label:number,...} with the same 1–12 labels for a comparison, or titles for a clickable flow." },
      { name: "unit", type: "string", max: 16, desc: "Bar value suffix, e.g. ms." },
      { name: "draw", type: "text", max: 48000, desc: "JS function body to draw each frame. See helpers below." },
      { name: "controls", type: "object[]", maxItems: 8, desc: "Sliders for draw: {key,label?,min,max,value,step?}. Read as v.key." },
      { name: "data", type: "object", desc: "JSON for draw, replaceable via widget.update." },
      { name: "duration", type: "number", min: 1, maxValue: 600, desc: "Total seconds, divided evenly among steps. Default 4 per step, 8 without steps." },
      { name: "timeline", type: "boolean", desc: "Set false for a static or slider-driven drawing with at most one step, to hide playback." },
      { name: "height", type: "integer", min: 120, maxValue: 800, desc: "Custom drawing height in pixels, default 280." },
    ],
    answer: '{"id"} for widget.update or widget.events.',
    run(s, input) {
      return showWidget(s, { title: input.title, html: scene(input), data: input.data });
    },
  }],
};
