// Match the person's words locally. Short terms like "chart" are too close to "chat"
// for arbitrary edits, so allow only swapped neighbours on those.
const cues = [
  "visual", "visuals", "visualize", "visualization", "visualizations", "visualizing", "visually",
  "explain", "explained", "explaining", "explanation", "explanations", "explainer", "illustrate", "illustration",
  "interactive", "interactively", "diagram", "diagrams", "flowchart", "schematic", "infographic", "walkthrough",
  "animate", "animated", "animation", "animations", "simulate", "simulation", "demonstrate", "demonstration",
  "manim", "remotion", "chart", "charts", "graph", "graphs", "draw", "plot", "plots", "plotting", "sketch",
  "viz", "visualise", "understand", "understanding", "intuition", "intuitive", "confused", "histogram", "scatterplot", "timeline", "heatmap", "breakdown", "compare",
];
const exact = new Set(cues);
const skip = new Set(["visualstudio", "remove", "remote", "promotion", "emotion", "motion", "revision", "relation", "company", "compile", "complete", "compute", "explainable", "virtualization", "virtualizations", "virtualisation", "installation", "configuration", "illustrator"]);
const edits = (n: number) => n >= 11 ? 3 : n >= 8 ? 2 : 1;

// Bounded edit distance with adjacent transpositions. Reuse three rows per request.
function close(a: string, b: string, rows: Uint8Array[]): boolean {
  // Very scrambled long words can still retain the distinctive middle of "visualization".
  const limit = b === "visualizations" && /s[ua]+li/.test(a) && a.length >= 13 ? 6 : edits(b.length);
  if (Math.abs(a.length - b.length) > limit) return false;
  if (b.length <= 6) {
    if (a.length !== b.length) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return i + 1 < a.length && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  let older = rows[0]!, prev = rows[1]!, cur = rows[2]!;
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let min = cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + Number(a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, older[j - 2]! + 1);
      cur[j] = d;
      min = Math.min(min, d);
    }
    if (min > limit) return false;
    [older, prev, cur] = [prev, cur, older];
  }
  return prev[b.length]! <= limit;
}

const topics = [
  {
    terms: ["shader", "shaders", "glsl", "wgsl", "hlsl", "pixels", "pixel", "convolution", "kernel", "sampling", "aliasing", "dithering", "blur", "sobel", "texture", "raymarching", "rasterization", "gamma", "tonemapping", "erosion", "heightmap", "gaussian"],
    phrase: /\b(?:image (?:processing|filtering)|color space|tone mapping|ray (?:tracing|marching)|edge detection)\b/,
    tip: "Use pixels() to compare input and output. Vary one parameter and inspect a sample. Identify simulated shader math and the color space",
  },
  {
    terms: ["algorithm", "algorithms", "quicksort", "mergesort", "sorting", "recursion", "dijkstra", "bfs", "dfs", "complexity", "traversal", "backpropagation", "pathfinding"],
    phrase: /\b(?:binary search|dynamic programming|big o|data structure|gradient descent|time complexity)\b/,
    tip: "Trace a small real example with steps and cells or a diagram. Highlight the changed state and the invariant or cost",
  },
  {
    terms: ["math", "maths", "mathematics", "formula", "equation", "equations", "derivative", "integral", "matrix", "matrices", "vector", "vectors", "gradient", "fourier", "fft", "calculus", "probability", "distribution", "interpolation", "eigenvalues", "spline", "variance", "logarithm", "polynomial"],
    phrase: /\b(?:linear algebra|dot product|cross product|sin|cos|tan|sqrt|log|f)\s*\(|\b(?:linear algebra|dot product|cross product)\b|[∑∫∂∇√∞]|\b[a-z]\s*(?:\^|\*\*)\s*\d/,
    tip: "Use plot() or geometry. Link the formula to a moving point or parameter, label axes and symbols, and show a concrete value",
  },
];

// Give source walkthroughs a dedicated tool without turning ordinary edit
// requests or math questions about functions into code explanations.
function codeHint(text: string, message: string, explicit: boolean, matches: (terms: string[]) => boolean) {
  const chart = /\b(?:flow ?charts?|call graph|sequence diagram)\b/.test(text) || matches(["flowchart", "flowcharts"]);
  const overview = /\b(?:overview|high ?level|architecture|pipeline|workflow|(?:request|control|data|code) flow|code ?base)\b/.test(text) || matches(["overview", "architecture"]);
  const changed = /\bwhat (?:did (?:you|we) change|changed)\b/.test(text);
  const intent = explicit || changed || chart || /\b(?:what|why|how|trace|overview|summarize|purpose|does|high ?level)\b/.test(text) || matches(["overview", "what", "does"]);
  if (!intent || (!explicit && !chart && !changed && /\b(?:add|fix|rename|delete|implement|apply|commit|push|merge|refactor|write|update|remove|revert|edit)\b/.test(text))) return "";
  const patch = changed || /\b(?:patch(?:es)?|diffs?(?! between)|hunks?|(?:these|this|the|your|code) changes?|commit|pull request|pr)\b/.test(text)
    || matches(["patch", "patches", "diff"]) || /^diff --git /m.test(message);
  const fields = !/\b(?:field of view|depth of field|vector field|distance field)\b/.test(text) &&
    (/\b(?:structs?|fields?|members?|properties|interface|record layout)\b/.test(text) || matches(["struct", "fields", "field", "members"]));
  // Keep call arguments for prompts like "what does sample(uv) do?" even
  // when backticks caused the normal text filter to remove the whole call.
  const call = /\b([a-z_]\w+)\([^()\n]*\)/i.exec(message);
  const fn = (call && !/^(?:sin|cos|tan|sqrt|log|exp|abs|ln|pow)$/i.test(call[1]!))
    || /\b(?:functions?|methods?|routine|fn|subroutine|implementation|this code|line by line|(?:this|these) lines?|snippet)\b/.test(text)
    || matches(["function", "functions", "method"]) || /\w+\s*\(\s*\)|\x60[\w.:]+(?:\([^\x60\n]*\))?\x60\s+do\b|\x60{3}(?:rust|cpp|ts|js|python|glsl|wgsl)\b/i.test(message);
  const action = chart ? "flow" : patch ? "patch" : fields ? "struct" : overview ? "flow"
    : fn && !/\b(?:math|plot|graph|curve|equation|derivative|quadratic|linear|exponential|trig|sin|cos|polynomial|probability|transfer function)\b/.test(text) ? "function" : "";
  if (!action) return "";
  return 'code: for a code explanation, read doroko {path:"code"} (GET /skill/code), then use code.' + action + ' (POST /code/' + action +
    '). Check the actual source or diff first. Let the interactive guide carry the explanation, with one short takeaway. Skip routine edits and simple or text-only answers';
}

// A topic helps choose the drawing. A file name, code sample or routine edit
// alone shouldn't turn a programming request into a lesson.
export function visualHint(message: string): string {
  const text = message.toLowerCase().replace(/```[^]*?```|`[^`\n]*`|https?:\/\/\S+|(?:^|\s)\S+\.(?:tsx?|jsx?|py|css|md|json|cpp|hpp|rs|glsl|wgsl|hlsl)\b/g, " ")
    .replace(/\bvisual (?:studio|regression)\b/g, " ").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (/\b(?:(?:plain )?text only|only (?:plain )?text|just (?:the )?(?:text|code|answer))\b/.test(text)) return "";
  if (/\b(?:no|without|skip|avoid|do not|don['’]?t) (?:want |any |a |an |use |draw |show |make |the |interactive )*(?:viz|visual\w*|diagrams?|graphs?|charts?|animations?|widgets?|plots?|interactive\w*|explain\w*|explanations?|flow ?charts?|(?:code )?walkthroughs?|code guides?)\b/.test(text)) return "";
  const words = new Set(text.match(/[a-z0-9]+/g));
  const rows = Array.from({ length: 3 }, () => new Uint8Array(24));
  const matches = (terms: string[]) => {
    for (const word of words) {
      if (word.length < 4 || word.length > 18 || skip.has(word)) continue;
      if (terms.some(term => close(word, term, rows))) return true;
    }
    return false;
  };
  const learning = /\b(?:how (?:does|do|did|would|is|are)|how .{0,50} works?|why (?:does|do|is|are|would)|walk me through|step by step|break (?:it|this|that) down|teach me|show me how|what happens (?:if|when)|side by side|help me get|don['’]?t get|make sense of|d3)\b/.test(text);
  const explicit = learning || [...words].some(word => exact.has(word)) || matches(cues);
  const code = codeHint(text, message, explicit, matches);
  if (code) return code;
  const question = /[?]|\b(?:why|what|how|when|which|derive|research|study|explore|intuition|versus|vs|difference|effect|behavior|proof|prove|solve)\b/.test(text);
  if (!explicit && !question && (words.size > 5 || /\b(?:add|update|remove|delete|fix|build|change|write|implement|rename|commit|push|run|debug|refactor|optimize|compile|port|move|use|test)\b/.test(text))) return "";
  const topic = topics.find(({ terms, phrase }) => phrase.test(text) || terms.some(term => words.has(term)) || matches(terms));
  if (!explicit && !topic) return "";
  return 'visual: for understanding or exploration, lead with an interactive visual in chat. Read doroko {path:"visual"} (GET /skill/visual), then use visual.show (POST /visual). ' +
    (topic?.tip ?? "Use a scrubbable diagram, graph or pixel comparison to show what changes and why") +
    ". Keep prose to one takeaway and one thing to try unless more detail is requested. Skip simple answers, routine edits and text-only requests";
}
