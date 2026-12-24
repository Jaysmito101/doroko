// Runs only in the opaque widget frame. The player owns time, so a frame can be
// reproduced on a seek, a parameter change, a new data message or a resize.
window.dorokoVisual = function (spec) {
  "use strict";
  const { title, steps, controls, draw, height = 280, duration, unit = "", timeline = true } = spec;
  const root = d3.select("#doroko-visual").text("");
  const count = steps.length || 1, seconds = duration ?? (steps.length ? count * 4 : 8);
  const v = Object.create(null), state = {};
  const color = (c = 1) => typeof c === "number" ? "var(--c" + c + ")" : c;
  const text = "var(--text)", muted = "var(--text-2)";
  const stage = root.append("div").attr("class", "stage");
  const svg = draw ? stage.append("svg").attr("height", height).attr("role", "img").attr("aria-label", title) : null;
  // The same trust boundary as widget.show: agent JS only runs in the iframe.
  const paint = draw && new Function("frame", '"use strict";\nconst {svg,d3,w,h,i,step,t,u,v,data,state,redraw,seek,dot,line,arrow,rect,label,plot,pixels,color} = frame;\n' + draw);
  let t = 0, index = -1, playing = false, request = 0, last = 0;
  const clamp = x => Math.min(1, Math.max(0, x));
  const button = (el, name, fn) => el.append("button").attr("type", "button").text(name).on("click", fn);

  // No-code views. Keep controls and step buttons mounted for keyboard focus.
  const keys = Object.keys(steps[0]?.bars ?? {});
  let nodes, bars, scale, cells;
  if (keys.length) {
    const values = steps.flatMap(s => Object.values(s.bars));
    scale = d3.scaleLinear([Math.min(0, d3.min(values)), Math.max(0, d3.max(values)) || 0], [0, 100]);
    bars = stage.attr("class", "stage bars").selectAll("div").data(keys).join("div").attr("class", "bar");
    bars.append("span").text(k => k);
    bars.append("output");
    bars.append("div").attr("class", "track").append("div").style("background", (_, j) => color(j % 6 + 1));
  } else if (!draw && steps[0]?.cells) {
    cells = stage.attr("class","stage cells").attr("role","list");
  } else if (!draw) {
    nodes = stage.attr("class", "stage flow").selectAll("button").data(steps).join("button")
      .on("click", (_, d) => seek(steps.indexOf(d) / count));
    nodes.append("b").text((_, i) => i + 1);
    nodes.append("span").text(s => s.title);
  }

  const readout = root.append("div").attr("class","readout");
  const chapter = root.append("div").attr("class", "chapter").attr("aria-live", "polite").attr("aria-atomic", "true");
  const heading = chapter.append("div");
  const counter = heading.append("span"), name = heading.append("strong");
  const caption = chapter.append("div").attr("class", "caption");
  if (!steps.length) chapter.remove();

  const sliders = root.append("div").attr("class", "params");
  for (const c of controls) {
    const field = sliders.append("label");
    field.append("span").text(c.label || c.key);
    const value = field.append("output");
    const input = field.append("input").attr("type", "range").attr("min", c.min).attr("max", c.max)
      .attr("step", c.step ?? "any").property("value", c.value).attr("aria-label", c.label || c.key);
    const read = () => {
      v[c.key] = input.node().valueAsNumber;
      value.text(d3.format(".5~g")(v[c.key]));
    };
    read();
    input.on("input", () => { read(); redraw(); });
  }

  const nav = root.append("div").attr("class", "transport");
  const play = button(nav, "Play", () => {
    if (playing) return pause();
    if (t >= 1) t = 0;
    playing = true;
    play.text("Pause");
    last = performance.now();
    request = requestAnimationFrame(tick);
  }).attr("class", "primary");
  const back = button(nav, "‹", () => seek((index - 1) / count)).attr("aria-label", "Previous step");
  const scrub = nav.append("input").attr("type", "range").attr("min", 0).attr("max", 1).attr("step", "any")
    .attr("aria-label", "Timeline").on("input", e => seek(e.target.valueAsNumber));
  const next = button(nav, "›", () => seek((index + 1) / count)).attr("aria-label", "Next step");
  if (count < 2) { back.remove(); next.remove(); }
  const speed = nav.append("select").attr("aria-label", "Playback speed");
  for (const rate of [0.5, 1, 1.5, 2]) speed.append("option").attr("value", rate).text(rate + "×").property("selected", rate === 1);
  if (!timeline || (!draw && count === 1)) nav.remove();

  function pause() {
    cancelAnimationFrame(request);
    playing = false;
    play.text(t >= 1 ? "Replay" : "Play");
  }
  function tick(now) {
    t = clamp(t + Math.max(0, now - last) * Number(speed.property("value")) / (1000 * seconds));
    last = now;
    if (t >= 1) pause();
    redraw();
    if (playing) request = requestAnimationFrame(tick);
  }
  function seek(time) {
    if (!Number.isFinite(time)) return;
    t = clamp(time);
    pause();
    redraw();
  }

  // Helpers share the same selection as raw D3 drawing. Coordinates are CSS
  // pixels even in a narrow side thread, so labels don't shrink with the view.
  function line(a,b,x,y,c,width=2) {
    return svg.append("line").attr("x1",a).attr("y1",b).attr("x2",x).attr("y2",y)
      .attr("stroke",color(c)).attr("stroke-width",width).attr("stroke-linecap","round");
  }
  function arrow(a,b,x,y,c) {
    const angle = Math.atan2(y-b,x-a);
    const wing = d => [x-9*Math.cos(angle+d), y-9*Math.sin(angle+d)];
    return svg.append("path").attr("d","M"+[a,b]+"L"+[x,y]+"M"+wing(.48)+"L"+[x,y]+"L"+wing(-.48))
      .attr("fill","none").attr("stroke",color(c)).attr("stroke-width",2).attr("stroke-linejoin","round");
  }
  function dot(x,y,r=5,c) {
    return svg.append("circle").attr("cx",x).attr("cy",y).attr("r",r).attr("fill",color(c));
  }
  function rect(x,y,w,h,c) {
    return svg.append("rect").attr("x",x).attr("y",y).attr("width",w).attr("height",h).attr("fill",color(c));
  }
  function label(x,y,s,c=text,size=13,anchor="middle") {
    return svg.append("text").attr("x",x).attr("y",y).attr("text-anchor",anchor)
      .attr("dominant-baseline","middle").attr("font-size",size).attr("fill",color(c)).text(s);
  }
  // Keep inspection local and independent of playback. Pointer motion only
  // updates the overlay and readout, even for costly pixel filters.
  let canvas, image, raster, overlay, curves = [], px = 0.5, py = 0.5;
  const fmt = d3.format(".4~g");
  function inspect() {
    overlay.selectAll("*").remove();
    const values = [];
    if (raster) {
      const { cols, rows, fn, before, w } = raster;
      const col = Math.min(cols-1, Math.floor(px*cols)), row = Math.min(rows-1, Math.floor(py*rows));
      const x = (col+.5)/cols, y = (row+.5)/rows;
      for (const stroke of ["#111","#fff"]) {
        overlay.append("circle").attr("cx",x*w).attr("cy",y*height).attr("r",6)
          .attr("stroke",stroke).attr("stroke-width",stroke === "#111" ? 4 : 2).attr("fill","none");
      }
      values.push([`[${col}, ${row}]`,muted]);
      const sample = f => [f(x,y,col,row)].flat().map(fmt).join(", ");
      if (before) values.push(["Before " + sample(before),text]);
      values.push([(before ? "After " : "Value ") + sample(fn),text]);
    } else {
      const {x,y} = curves[0];
      const a = x.invert(d3.interpolateNumber(...x.range())(px));
      overlay.append("line").attr("x1",x(a)).attr("x2",x(a)).attr("y1",y.range()[0]).attr("y2",y.range()[1])
        .attr("stroke",muted).attr("stroke-dasharray","3 4");
      values.push(["x " + fmt(a),muted]);
      for (const {fn,c,name} of curves) {
        const b = fn(a);
        if (Number.isFinite(b) && y(b) >= y.range()[1] && y(b) <= y.range()[0]) {
          overlay.append("circle").attr("cx",x(a)).attr("cy",y(b)).attr("r",4).attr("fill",color(c)).attr("stroke","var(--surface)");
        }
        values.push([name + " " + (Number.isFinite(b) ? fmt(b) : "—"),color(c)]);
      }
    }
    readout.selectAll("span").data(values).join("span").style("color",d => d[1]).text(d => d[0]);
  }
  function point(e) {
    if (!raster && !curves.length) return;
    const [x,y] = d3.pointer(e, stage.node());
    const [left,right] = raster ? [0,raster.w] : curves[0].x.range();
    px = clamp((x-left)/(right-left));
    py = clamp(y/height);
    inspect();
  }
  stage.on("pointerdown",point).on("pointermove",point).on("keydown",e => {
    if ((!raster && !curves.length) || !["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    px = clamp(px + ((e.key === "ArrowRight") - (e.key === "ArrowLeft")) / (raster?.cols ?? 100));
    py = clamp(py + ((e.key === "ArrowDown") - (e.key === "ArrowUp")) / (raster?.rows ?? 100));
    inspect();
  });

  function pixels(fn, {cols=160, rows, before, split=.5}={}) {
    if (raster || curves.length) throw Error("Use one pixels scene or plots per frame");
    const w = stage.node().clientWidth || 1;
    rows ??= Math.max(1, Math.round(cols*height/w));
    if (![cols,rows].every(n => Number.isInteger(n) && n >= 1 && n <= 512)) throw Error("Use 1–512 pixel columns and rows");
    if (!canvas) canvas = stage.insert("canvas","svg").node();
    const ctx = canvas.getContext("2d");
    if (!image || image.width !== cols || image.height !== rows) {
      canvas.width = cols;
      canvas.height = rows;
      image = ctx.createImageData(cols,rows);
    }
    canvas.hidden = false;
    raster = {cols,rows,fn,before,w};
    const boundary = clamp(split), buf = image.data;
    let k = 0;
    for (let j=0; j<rows; j++) {
      const y = (j+.5)/rows;
      for (let i=0; i<cols; i++) {
        const x = (i+.5)/cols;
        const rgb = (before && x < boundary ? before : fn)(x,y,i,j);
        if (typeof rgb === "number") {
          buf[k++] = rgb*255; buf[k++] = rgb*255; buf[k++] = rgb*255;
        } else {
          buf[k++] = rgb[0]*255; buf[k++] = rgb[1]*255; buf[k++] = rgb[2]*255;
        }
        buf[k++] = 255;
      }
    }
    ctx.putImageData(image,0,0);
    if (before) {
      line(w*boundary,0,w*boundary,height,"#1119",4);
      line(w*boundary,0,w*boundary,height,"white",2);
    }
  }
  function plot(fn,xd,yd,c=curves.length%6+1,name="y"+(curves.length+1)) {
    if (raster) throw Error("Use one pixels scene or plots per frame");
    const w = stage.node().clientWidth, h = height;
    const x = d3.scaleLinear(xd,[44,w-24]), y = d3.scaleLinear(yd,[h-30,20]);
    if (!curves.length) {
      const axes = svg.append("g").attr("class","axes").attr("color",muted);
      axes.append("g").attr("transform","translate(0,"+y.range()[0]+")").call(d3.axisBottom(x).ticks(Math.max(2,Math.floor(w/70))));
      axes.append("g").attr("transform","translate(44,0)").call(d3.axisLeft(y).ticks(5).tickSize(68-w).tickPadding(8));
      axes.selectAll("line").attr("stroke","var(--border)");
      axes.selectAll("path").attr("stroke","var(--border-strong)");
    } else if (String(xd) !== String(curves[0].x.domain()) || String(yd) !== String(curves[0].y.domain())) {
      throw Error("Overlaid plots need matching axis domains");
    }
    curves.push({fn,x,y,c,name});
    const pts = d3.range(0,401).map(n => { const a = xd[0]+(xd[1]-xd[0])*n/400; return [a,fn(a)]; });
    const path = d3.line().defined(p => Number.isFinite(p[1])).x(p => x(p[0])).y(p => y(p[1]));
    svg.append("path").attr("fill","none").attr("stroke",color(c)).attr("stroke-width",2.5)
      .style("clip-path","inset(20px 24px 30px 44px) view-box").attr("d",path(pts));
    return {x,y};
  }

  function redraw() {
    const i = Math.min(count-1, Math.floor(t*count + 1e-10)), u = clamp(t*count-i), step = steps[i];
    scrub.property("value",t).attr("aria-valuetext",Math.round(t*100) + "%");
    if (i !== index) {
      index = i;
      counter.text((i+1) + " / " + count);
      name.text(step?.title);
      caption.text(step?.caption || "");
      back.property("disabled",i === 0);
      next.property("disabled",i === count-1);
      nodes?.attr("aria-current",(_,j) => i === j ? "step" : null);
      if (cells) {
        const items = cells.selectAll("div").data(step.cells).join("div").attr("role","listitem")
          .attr("aria-current",(_,j) => step.active?.includes(j) ? "true" : null).text(d => d);
        items.append("small").text((_,j) => j);
      }
    }
    if (bars) {
      const following = steps[Math.min(count-1,i+1)].bars, ease = d3.easeCubicInOut(Math.max(0,u*4-3));
      bars.each(function(k) {
        const value = d3.interpolateNumber(step.bars[k],following[k])(ease);
        d3.select(this).select("output").text(d3.format(",.5~g")(value) + (unit ? " " + unit : ""));
        d3.select(this).select(".track div").style("margin-left", Math.min(scale(0),scale(value))+"%")
          .style("width", Math.abs(scale(value)-scale(0))+"%");
      });
    }
    if (paint) {
      if (!stage.node().clientWidth) return;
      svg.selectAll("*").remove();
      curves = [];
      raster = null;
      try {
        paint({svg,d3,w:stage.node().clientWidth,h:height,i,step,t,u,v,data:doroko.data,state,redraw,seek,dot,line,arrow,rect,label,plot,pixels,color});
        if (canvas && !raster) canvas.hidden = true;
        const probe = raster || curves.length;
        stage.attr("tabindex",probe ? 0 : null).attr("aria-label",probe ? "Tap or use arrow keys to inspect values" : null);
        if (probe) {
          overlay = svg.append("g").attr("pointer-events","none");
          inspect();
        } else readout.text("");
      } catch (error) { pause(); throw error; }
    }
  }
  doroko.onData(redraw);
  new ResizeObserver(redraw).observe(stage.node());
  document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); });
  redraw();
};
