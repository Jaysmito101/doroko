// Read-only walkthroughs in the visual frame. Render excerpts as text, even
// when the code being discussed is itself HTML or JavaScript.
window.dorokoCode = function (spec) {
  "use strict";
  const { kind, items, summary, ref, lines, startLine, edges } = spec;
  const root = d3.select("#doroko-visual").text("").classed("guide", true);
  const button = (parent, label, click) => parent.append("button").attr("type", "button").text(label).on("click", click);
  const box = (parent, cls) => parent.append("div").attr("class", cls);
  const focus = (el, selected) => el.attr("aria-current", selected ? "step" : null);
  const heading = (item, j) => (j + 1) + ". " + (item.title ?? item.name);
  if (summary) box(root, "summary").text(summary);
  if (ref) root.append("code").attr("class", "muted").text(ref);
  const nav = box(root, "guide-nav"), history = [];
  const flow = kind === "flow";
  let index = 0;
  const back = button(nav, flow ? "Back" : "‹", () => select(flow ? history.pop() : index - 1, false))
    .attr("aria-label", flow ? "Back" : "Previous step");
  const picker = nav.append("select").attr("aria-label", "Jump to").on("change", () => select(picker.node().selectedIndex));
  picker.selectAll("option").data(items).join("option").text(heading);
  const next = flow ? button(nav, "Start", () => select(0)) :
    button(nav, "›", () => select(index + 1)).attr("aria-label", "Next step");
  if (items.length === 1) nav.remove();

  const view = box(root, "guide-view");
  const detail = box(root, "guide-detail").attr("aria-live", "polite").attr("aria-atomic", "true");
  const choices = box(root, "guide-choices");

  // Scroll only the inner pane. Scrolling the surrounding conversation would
  // interrupt reading when the card first mounts or changes height.
  function reveal(el) {
    const pane = view.node(), a = pane.getBoundingClientRect(), b = el.node().getBoundingClientRect();
    if (b.top < a.top || b.bottom > a.bottom) pane.scrollTop += b.top - a.top - Math.max(0, (a.height - b.height) / 2);
    if (b.left < a.left || b.right > a.right) pane.scrollLeft += b.left - a.left - (a.width - b.width) / 2;
  }

  function patch() {
    const toolbar = box(view, "patch-tools"), location = box(toolbar, "patch-file");
    const modes = box(toolbar, "patch-modes");
    const pane = box(view, "source");
    let mode = "Diff";
    for (const name of ["Diff", "Before", "After"]) {
      button(modes, name, () => { mode = name; render(); });
    }
    function render() {
      const item = items[index];
      location.text("").append("code").text(item.file);
      location.append("b").attr("class", "plus").text("+" + item.adds);
      location.append("b").attr("class", "minus").text("−" + item.dels);
      modes.selectAll("button").attr("aria-pressed", function () { return this.textContent === mode; });
      pane.text("").node().scrollTop = 0;
      box(pane, "hunk").text(item.header);
      for (const { kind, text, o, n, hl } of item.lines) {
        if ((mode === "Before" && kind === "add") || (mode === "After" && kind === "del")) continue;
        const row = box(pane, "line " + kind);
        if (mode !== "After") row.append("small").text(o ?? "");
        if (mode !== "Before") row.append("small").text(n ?? "");
        row.append("b").text(kind === "add" ? "+" : kind === "del" ? "−" : "");
        const code = row.append("code");
        if (hl) {
          code.append("span").text(text.slice(0, hl[0]));
          code.append("mark").text(text.slice(...hl));
          code.append("span").text(text.slice(hl[1]));
        } else code.text(text);
      }
    }
    return render;
  }

  function fields() {
    view.classed("field-list", true);
    const rows = items.map((item, j) => {
      const row = button(view, "", () => select(j));
      row.append("code").text(item.name);
      row.append("code").text(item.type);
      return row;
    });
    return () => {
      rows.forEach((row, j) => focus(row, index === j));
      reveal(rows[index]);
    };
  }

  function trace() {
    view.classed("source", true);
    const covers = (item, line) => item.line <= line && line <= (item.end ?? item.line);
    const rows = lines.map((text, j) => {
      const target = items.findIndex(item => covers(item, j + 1));
      const row = target < 0 ? view.append("div") : button(view, "", () => select(target));
      row.attr("class", "line").append("small").text(startLine + j);
      row.append("code").text(text);
      return row;
    });
    return () => {
      rows.forEach((row, j) => focus(row, covers(items[index], j + 1)));
      reveal(rows[items[index].line - 1]);
    };
  }

  function chart() {
    // Lay out a spanning tree. Show joins and back edges as numbered links to
    // the original node, so loops never duplicate entire subtrees.
    const nodes = items.map((item, j) => ({ ...item, id: j + 1, outgoing: [] }));
    for (const edge of edges) nodes[edge.from - 1].outgoing.push(edge);
    const seen = new Set([1]);
    for (const id of seen) {
      for (const edge of nodes[id - 1].outgoing) {
        edge.link = seen.has(edge.to);
        seen.add(edge.to);
      }
    }
    view.classed("map", true);
    function branch(parent, node, edge) {
      const limb = box(parent, "limb");
      if (edge) box(limb, "edge").text(edge.label ?? "");
      const card = button(limb, "", () => select(node.id - 1));
      card.append("b").text((edge?.link ? "↪ " : "") + node.id);
      card.append("span").text(node.title);
      if (edge?.link) { card.classed("jump", true); return; }
      node.card = card;
      if (!node.outgoing.length) return;
      const children = box(limb, "branches");
      for (const e of node.outgoing) branch(children, nodes[e.to - 1], e);
    }
    branch(view, nodes[0]);
    return () => {
      nodes.forEach((node, j) => focus(node.card, index === j));
      const node = nodes[index];
      reveal(node.card);
      choices.text("");
      for (const e of node.outgoing) {
        const dest = nodes[e.to - 1];
        button(choices, (e.label ?? "Next") + " → " + dest.title, () => {
          select(e.to - 1);
          picker.node().focus({ preventScroll: true });
        });
      }
    };
  }

  const render = ({ patch, struct: fields, function: trace, flow: chart })[kind]();
  function select(j, remember = true) {
    if (!items[j]) return;
    if (flow && remember && index !== j) {
      history.push(index);
      if (history.length > 100) history.shift();
    }
    index = j;
    const item = items[j];
    picker.node().selectedIndex = j;
    back.property("disabled", flow ? !history.length : j === 0);
    next.property("disabled", flow ? j === 0 : j === items.length - 1);
    detail.text("").append("strong").text(item.title ?? item.name);
    if (item.ref) detail.append("code").attr("class", "muted").text(item.ref);
    detail.append("div").text(item.why);
    for (const [key, label] of [["example", "Example"], ["usedBy", "Used by"], ["state", "State"]]) {
      if (!item[key]) continue;
      const row = box(detail, "guide-value");
      row.append("span").text(label);
      row.append("code").text(item[key]);
    }
    render();
  }
  select(0);
};
