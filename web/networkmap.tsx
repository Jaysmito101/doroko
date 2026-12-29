import { STATIC } from "./build.ts";
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type Simulation, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api, rpc } from "./api.ts";
import type { Device } from "./devices.tsx";
import { Icon } from "./icons.tsx";
import { go } from "./router.ts";
import { nameBrowser } from "./live.ts";
import type { BrowserRoute } from "../shared/protocol.ts";
import { Badge, Button, IconButton, Segmented, Sheet } from "./ui.tsx";

type Link = { id: string; name: string; via: string[]; transport: string; signaling: string; ms: number | null };
type Browser = { id: string; name: string; tabs: number; current: boolean; routes?: BrowserRoute[] };
/** One of the account's connections as the server sees it. */
type Wire = { id: string; since: number; ms: number | null; ips: string[] };
type ServerInfo = { version: string; protocol: number; startedAt: number; now: number; relay: { allowed: boolean; on: boolean; channels: number }; devices: Wire[]; browsers: Wire[] };
type Kind = "server" | "device" | "browser";
type Route = "server" | "direct" | "relay" | "mesh" | "connecting";
type NodeData = { id: string; name: string; detail: string; kind: Kind; device?: string };
type Hop = { route: Route; text: string; ms?: number | null; from?: string };
type Edge = { key: string; a: string; b: string; route: Route; hops: Hop[]; ms: number | null };
type GNode = NodeData & SimulationNodeDatum & { w: number };
type View = { x: number; y: number; k: number };
type GLink = SimulationLinkDatum<GNode> & { route: Route };

const ROUTE_LABEL: Record<Route, string> = { server: "Server", direct: "Peer-to-peer", relay: "Relay", mesh: "Mesh hop", connecting: "Connecting" };
const ROUTE_TONE = { server: "neutral", direct: "ok", relay: "warn", mesh: "accent", connecting: "warn" } as const;
const RANK: Route[] = ["direct", "relay", "mesh", "connecting", "server"];
const NODE_H = 44;
const ms = (v: number | null | undefined) => v == null ? "" : v === 0 ? "<1 ms" : v + " ms";
const nodeWidth = (n: NodeData) => Math.round(Math.min(210, Math.max(100, Math.max(clip(n.name).length * 7.6, n.detail.length * 6) + 28)));
const lasted = (t: number) => { const m = Math.max(0, Math.floor(t / 60_000)); return m < 1 ? "less than a minute" : m < 60 ? m + " min" : m < 2880 ? Math.floor(m / 60) + " h" : Math.floor(m / 1440) + " days"; };
const clip = (s: string, max = 24) => s.length > max ? s.slice(0, max - 1) + "…" : s;

function usePoll<T,>(key: string, read: () => Promise<T>) {
  const [snapshot, set] = useState<{ key: string; data: T | null }>();
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!document.hidden) {
        const data = await read().catch(() => null);
        if (stopped) return;
        set({ key, data });
      }
      timer = setTimeout(poll, 10000);
    }
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [key]);
  return snapshot?.key === key ? snapshot.data : undefined;
}

/** Everything the map draws, from the server's own connections, its browser list and each online device's own view of its peers. */
function buildGraph(online: Device[], browsers: Browser[] | null | undefined, links: Map<string, Link[] | null> | null | undefined, alias?: { id: string; name: string }, server?: ServerInfo | null) {
  const down = browsers === null; // the server does not answer: the devices are still reached directly
  const nodes = new Map<string, NodeData>([["server", { id: "server", name: "Doroko", detail: down ? "Server · not reachable" : "Server" + (server ? " · v" + server.version : ""), kind: "server" }]]);
  for (const b of browsers ?? []) nodes.set("b:" + b.id, { id: "b:" + b.id, kind: "browser", name: alias?.id === b.id ? alias.name : b.name,
    detail: (b.current ? "You · " : "") + b.tabs + (b.tabs === 1 ? " tab" : " tabs") });
  for (const d of online) nodes.set("d:" + d.id, { id: "d:" + d.id, kind: "device", name: d.name, detail: d.os + (d.arch ? "/" + d.arch : ""), device: d.id });
  const name = (id: string) => nodes.get(id)?.name ?? id.slice(2);
  const edges = new Map<string, Edge>();
  const add = (a: string, b: string, hop: Hop) => {
    if (a === b || !nodes.has(a) || !nodes.has(b)) return;
    if (a > b && a !== "server") [a, b] = [b, a];
    const key = a + "|" + b;
    const e = edges.get(key) ?? { key, a, b, route: hop.route, hops: [], ms: null };
    e.hops.push(hop);
    e.route = RANK.find((r) => e.hops.some((h) => h.route === r))!;
    if (hop.ms != null) e.ms = e.ms == null ? hop.ms : Math.min(e.ms, hop.ms);
    edges.set(key, e);
  };
  const wires = new Map<string, Wire>([...(server?.browsers ?? []).map((w) => ["b:" + w.id, w] as const), ...(server?.devices ?? []).map((w) => ["d:" + w.id, w] as const)]);
  for (const n of nodes.values()) {
    if (n.kind === "server" || down) continue;
    const w = wires.get(n.id);
    if (server && !w) continue; // reached through another device, not connected to the server
    add("server", n.id, { route: "server", ms: w?.ms, text: (n.kind === "browser" ? "Dashboard connection" : "Device uplink") + (w ? ` · for ${lasted(server!.now - w.since)} · from ${w.ips.join(", ")}` : "") });
  }
  for (const b of browsers ?? []) for (const r of b.routes ?? [])
    add("b:" + b.id, "d:" + r.dev, { route: r.kind === "server" ? "relay" : r.kind, from: name("b:" + b.id),
      text: r.kind === "direct" ? "WebRTC, browser to device" : r.kind === "relay" ? "WebRTC through a TURN relay" : r.kind === "server" ? "Through the Doroko server's relay" : "Negotiating a route" });
  const mesh: { path: string[]; ms: number | null }[] = [];
  for (const [src, routes] of links ?? []) for (const r of routes ?? []) {
    if (!r.via.length) { add("d:" + src, "d:" + r.id, { route: /relay/i.test(r.transport) ? "relay" : "direct", ms: r.ms, from: name("d:" + src), text: r.transport + " · set up via " + r.signaling }); continue; }
    const path = [src, ...r.via, r.id].map((id) => "d:" + id);
    mesh.push({ path: path.map(name), ms: r.ms });
    for (let i = 1; i < path.length; i++) add(path[i - 1]!, path[i]!, { route: "mesh", from: name(path[0]!), text: "Carries " + name(path[0]!) + " → " + name(path.at(-1)!) });
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()], mesh, name };
}

export function NetworkMap({ devices, close }: { devices: Device[]; close: () => void }) {
  const online = devices.filter((d) => d.online);
  const browsers = usePoll("browsers", async () => {
    const result = await api<Browser[]>("/api/network/browsers");
    if (!result.ok) throw Error();
    return result.data;
  });
  const links = usePoll(JSON.stringify(online.map((d) => d.id)), async () =>
    new Map(await Promise.all(online.map(async (d) => [d.id, await rpc<Link[]>(d.id, "network.status").catch(() => null)] as const))));
  const server = usePoll("server", async () => {
    const result = await api<ServerInfo>("/api/network/server");
    if (!result.ok) throw Error();
    return result.data;
  });
  const [alias, setAlias] = useState<{ id: string; name: string }>();
  const [sel, setSel] = useState<{ node?: string; edge?: string }>({});
  const [hot, setHot] = useState<string>();
  const [filter, setFilter] = useState<"all" | "peer" | "relay" | "server">("all");
  const graph = buildGraph(online, browsers, links, alias, server);
  const current = browsers?.find((b) => b.current);
  const offline = devices.filter((d) => !d.online);
  const unavailable = online.filter((d) => links?.get(d.id) === null);
  const selNode = graph.nodes.find((n) => n.id === sel.node);
  const mine = graph.edges.filter((e) => !sel.node || e.a === sel.node || e.b === sel.node);
  const count = (f: (e: Edge) => boolean, from = mine) => from.filter(f).length;
  const isPeer = (e: Edge) => e.route === "direct" || e.route === "mesh" || e.route === "connecting";
  const shown = mine
    .filter((e) => filter === "all" || (filter === "peer" ? isPeer(e) : e.route === filter))
    .sort((x, y) => RANK.indexOf(x.route) - RANK.indexOf(y.route) || graph.name(x.a).localeCompare(graph.name(y.a)));
  const focusEdge = hot ?? sel.edge;

  return <Sheet title="Network map" full onClose={close}>
    <div class="nmap">
      <section class="nmap-stage" aria-label="Network graph">
        <Graph nodes={graph.nodes} edges={graph.edges} sel={sel} focusEdge={focusEdge} onSelect={(node) => setSel(node ? { node } : {})} />
      </section>
      <aside class="nmap-side">
        <div class="nmap-stats">
          <div><strong>{online.length}<small>/{devices.length}</small></strong><span>devices online</span></div>
          <div><strong>{browsers?.length ?? "–"}</strong><span>browsers</span></div>
          <div><strong>{count((e) => e.route === "direct", graph.edges)}</strong><span>peer links</span></div>
          <div><strong>{count((e) => e.route === "relay", graph.edges)}</strong><span>relayed</span></div>
        </div>

        {selNode && <div class="nmap-focus">
          <div class="row"><span class="nmap-kind" data-kind={selNode.kind} /><div class="grow stack tight"><strong>{selNode.name}</strong><span class="small faint">{selNode.detail}</span></div>
            <IconButton icon="x" label="Clear selection" onClick={() => setSel({})} /></div>
          {selNode.device && <Button sm icon="arrow-right" onClick={() => { close(); go(["d", selNode.device!]); }}>Open device</Button>}
        </div>}

        {!STATIC && (!selNode || selNode.kind === "server") && <section class="stack tight">
          <h3>Server</h3>
          {browsers === null ? <p class="small warn-text">The server does not answer. Devices you are already connected to keep working.</p>
            : server ? <dl class="nmap-server">
              <div><dt>Address</dt><dd>{location.host}</dd></div>
              <div><dt>Version</dt><dd>{server.version} <span class="faint">(protocol {server.protocol})</span></dd></div>
              <div><dt>Running for</dt><dd>{lasted(server.now - server.startedAt)}</dd></div>
              <div><dt>Connected</dt><dd>{server.devices.length} {server.devices.length === 1 ? "device" : "devices"}, {server.browsers.length} {server.browsers.length === 1 ? "browser" : "browsers"}</dd></div>
              <div><dt>Relay</dt><dd>{!server.relay.allowed ? "Not offered by this server" : !server.relay.on ? "Off" : server.relay.channels ? `Carrying ${server.relay.channels} ${server.relay.channels === 1 ? "channel" : "channels"}` : "On, not in use"}</dd></div>
            </dl> : <p class="small faint">{server === null ? "This server does not report its connections yet." : "Checking the server…"}</p>}
        </section>}

        <section class="stack tight">
          <div class="row nmap-head"><h3 class="grow">{selNode ? "Connections of " + selNode.name : "Connections"}</h3><span class="xs faint">Updates every 10s</span></div>
          <Segmented value={filter} label="Show connections" onChange={(v) => setFilter(v as typeof filter)} options={[
            ["all", `All ${mine.length}`], ["peer", `Peer ${count(isPeer)}`], ["relay", `Relay ${count((e) => e.route === "relay")}`], ["server", `Server ${count((e) => e.route === "server")}`]]} />
          {browsers === undefined || links === undefined ? <p class="small faint">Checking routes…</p> : null}
          {!STATIC && browsers === null && selNode && selNode.kind !== "server" && <p class="small warn-text">Browser status unavailable.</p>}
          {!!unavailable.length && <p class="small warn-text">No route report from {unavailable.map((d) => d.name).join(", ")}.</p>}
          {links !== undefined && !shown.length && <p class="small faint">No connections here.</p>}
          <ul class="nconn">
            {shown.map((e) => <li key={e.key}>
              <button type="button" class="nconn-row" data-route={e.route} aria-pressed={sel.edge === e.key}
                onMouseEnter={() => setHot(e.key)} onMouseLeave={() => setHot(undefined)} onFocus={() => setHot(e.key)} onBlur={() => setHot(undefined)}
                onClick={() => setSel(sel.edge === e.key ? {} : { node: sel.node, edge: e.key })}>
                <span class="nconn-top">
                  <span class="nconn-ends truncate"><b>{graph.name(e.a)}</b><i aria-label="to">↔</i><b>{graph.name(e.b)}</b></span>
                  {e.ms != null && <span class="nconn-ms">{ms(e.ms)}</span>}
                  <Badge tone={ROUTE_TONE[e.route]}>{ROUTE_LABEL[e.route]}</Badge>
                </span>
                {e.hops.map((h, i) => <span class="nconn-hop" key={i}>{h.text}{e.hops.length > 1 && h.from ? ` · from ${h.from}` : ""}{e.hops.length > 1 && h.ms != null ? ` · ${ms(h.ms)}` : ""}</span>)}
              </button>
            </li>)}
          </ul>
        </section>

        {!!graph.mesh.length && <section class="stack tight"><h3>Mesh routes</h3>
          {graph.mesh.map((m) => <div class="nconn-hop" key={m.path.join(">")}>{m.path.join(" → ")}{m.ms != null ? " · " + ms(m.ms) : ""}</div>)}</section>}
        {!!offline.length && <p class="small faint">Offline · {offline.map((d) => d.name).join(", ")}</p>}
        {current && <BrowserName key={current.id} current={current} onSaved={(name) => setAlias({ id: current.id, name })} />}
      </aside>
    </div>
  </Sheet>;
}

function BrowserName({ current, onSaved }: { current: Browser; onSaved: (name: string) => void }) {
  const [error, setError] = useState("");
  return <form class="nmap-name" onSubmit={(e) => {
    e.preventDefault();
    const value = String(new FormData(e.currentTarget).get("name")).trim();
    if (!value) return;
    try { nameBrowser(current.id, value); onSaved(value); setError(""); } catch { setError("Could not save this name in browser storage."); }
  }}>
    <label for="browser-name" class="small">This browser’s name on the map</label>
    <div class="cluster"><input class="grow" id="browser-name" name="name" required maxLength={64} defaultValue={current.name} />
      <Button sm type="submit">Save</Button></div>
    {error && <p role="alert" class="small err-text">{error}</p>}
  </form>;
}

/**
 * A force-directed layout (d3-force) drawn as SVG: drag a node to pin it, double-click to release it, drag the background to pan,
 * scroll or pinch to zoom. The server stays pinned in the middle until moved. Positions survive the 10s refresh; only new nodes relayout.
 */
function Graph({ nodes, edges, sel, focusEdge, onSelect }: {
  nodes: NodeData[]; edges: Edge[]; sel: { node?: string; edge?: string }; focusEdge?: string; onSelect: (id?: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null), svg = useRef<SVGSVGElement>(null);
  const store = useRef(new Map<string, GNode>());
  const sim = useRef<Simulation<GNode, GLink>>(undefined);
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const touched = useRef(false); // the user moved the view: stop auto-fitting
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [, setFrame] = useState(0);
  const redraw = () => setFrame((f) => f + 1);

  // Merge fresh data into the persistent node objects so positions, pins and velocity survive each poll.
  const list = nodes.map((n) => {
    const old = store.current.get(n.id);
    const g = Object.assign(old ?? ({} as GNode), n, { w: nodeWidth(n) });
    if (!old) store.current.set(n.id, g);
    return g;
  });
  for (const id of [...store.current.keys()]) if (!nodes.some((n) => n.id === id)) store.current.delete(id);
  // The server sits in the middle of its connections. Without any it moves aside, or lines between devices would seem to run through it.
  const homeY = edges.some((e) => e.a === "server") ? 0 : -150;
  const shape = list.map((n) => n.id).join(",") + "#" + edges.map((e) => e.key).join(",");

  const fit = () => {
    if (!size.w || !list.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of list) { x0 = Math.min(x0, n.x! - n.w / 2); x1 = Math.max(x1, n.x! + n.w / 2); y0 = Math.min(y0, n.y! - NODE_H / 2); y1 = Math.max(y1, n.y! + NODE_H / 2); }
    const k = Math.min(1.1, (size.w - 64) / Math.max(1, x1 - x0), (size.h - 96) / Math.max(1, y1 - y0));
    view.current = { k, x: size.w / 2 - (x0 + x1) / 2 * k, y: size.h / 2 - (y0 + y1) / 2 * k };
    redraw();
  };

  useLayoutEffect(() => {
    const el = host.current!;
    const ro = new ResizeObserver(([e]) => setSize({ w: e!.contentRect.width, h: e!.contentRect.height }));
    ro.observe(el);
    return () => { ro.disconnect(); sim.current?.stop(); };
  }, []);

  useEffect(() => {
    const s = sim.current ??= forceSimulation<GNode, GLink>()
      .force("charge", forceManyBody<GNode>().strength(-1400))
      .force("x", forceX<GNode>(0).strength(0.05)).force("y", forceY<GNode>(0).strength(0.05))
      .force("collide", forceCollide<GNode>((d) => d.w / 2 + 16))
      .on("tick", redraw).stop();
    // Pull the layout into the stage's shape: tall on a phone, wide on a desktop.
    const el = host.current!, aspect = el.clientWidth / Math.max(1, el.clientHeight);
    s.force("x", forceX<GNode>(0).strength(aspect < 1 ? 0.22 : 0.05)).force("y", forceY<GNode>(0).strength(aspect < 1 ? 0.03 : 0.08));
    let fresh = false;
    const hub = store.current.get("server");
    if (hub?.fx === 0 && hub.fy !== homeY && (hub.fy === 0 || hub.fy === -150)) { hub.fy = hub.y = homeY; fresh = true; } // not where someone dragged it
    for (const n of list) {
      if (n.x != null) continue;
      fresh = true;
      const near = edges.map((e) => e.a === n.id ? e.b : e.b === n.id ? e.a : "").map((id) => store.current.get(id)).find((m) => m?.x != null && m.id !== "server");
      const a = Math.random() * Math.PI * 2;
      n.x = (near?.x ?? 0) + Math.cos(a) * 120; n.y = (near?.y ?? 0) + Math.sin(a) * 120;
      if (n.id === "server") { n.fx = 0; n.fy = homeY; }
    }
    s.nodes(list).force("link", forceLink<GNode, GLink>(edges.map((e) => ({ source: e.a, target: e.b, route: e.route })))
      .id((d) => d.id)
      .distance((l) => l.route === "server" ? 230 : 170)
      .strength((l) => l.route === "server" ? 0.12 : 0.6));
    if (fresh) { s.alpha(1); for (let i = 0; i < 300; i++) s.tick(); if (!touched.current) fit(); else redraw(); }
  }, [shape]);

  useEffect(() => { if (!touched.current) fit(); }, [size.w, size.h]);

  const zoomAt = (px: number, py: number, k: number) => {
    const v = view.current, nk = Math.min(3, Math.max(0.25, k));
    view.current = { k: nk, x: px - (px - v.x) * nk / v.k, y: py - (py - v.y) * nk / v.k };
    touched.current = true; redraw();
  };
  useEffect(() => {
    const el = svg.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(e.clientX - r.left, e.clientY - r.top, view.current.k * Math.exp(-e.deltaY * 0.0015));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  // Pointer gestures: one pointer drags a node or pans, two pointers pinch-zoom.
  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  const drag = useRef<{ mode: "node"; node: GNode; pin: [number | null | undefined, number | null | undefined]; moved: boolean; sx: number; sy: number } | { mode: "pan"; v: View; sx: number; sy: number; moved: boolean } | { mode: "pinch"; d: number; k: number } | undefined>(undefined);
  const local = (e: PointerEvent) => { const r = svg.current!.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const world = (p: { x: number; y: number }) => ({ x: (p.x - view.current.x) / view.current.k, y: (p.y - view.current.y) / view.current.k });
  const pinch = () => { const [a, b] = [...ptrs.current.values()]; return { d: Math.hypot(a!.x - b!.x, a!.y - b!.y), mx: (a!.x + b!.x) / 2, my: (a!.y + b!.y) / 2 }; };
  const down = (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    svg.current!.setPointerCapture(e.pointerId);
    const p = local(e);
    ptrs.current.set(e.pointerId, p);
    if (ptrs.current.size === 2) { drag.current = { mode: "pinch", d: pinch().d, k: view.current.k }; return; }
    const id = (e.target as Element).closest("[data-node]")?.getAttribute("data-node");
    const node = id ? store.current.get(id) : undefined;
    if (node) { drag.current = { mode: "node", node, pin: [node.fx, node.fy], moved: false, sx: p.x, sy: p.y }; node.fx = node.x; node.fy = node.y; }
    else drag.current = { mode: "pan", v: { ...view.current }, sx: p.x, sy: p.y, moved: false };
  };
  const move = (e: PointerEvent) => {
    if (!ptrs.current.has(e.pointerId)) return;
    const p = local(e);
    ptrs.current.set(e.pointerId, p);
    const d = drag.current;
    if (!d) return;
    if (d.mode === "pinch") { if (ptrs.current.size === 2) { const q = pinch(); zoomAt(q.mx, q.my, d.k * q.d / d.d); } return; }
    if (!d.moved && Math.hypot(p.x - d.sx, p.y - d.sy) < 4) return;
    d.moved = true;
    if (d.mode === "node") { const w = world(p); d.node.fx = w.x; d.node.fy = w.y; sim.current?.alphaTarget(0.25).restart(); }
    else { view.current = { ...d.v, x: d.v.x + p.x - d.sx, y: d.v.y + p.y - d.sy }; touched.current = true; redraw(); }
  };
  const up = (e: PointerEvent) => {
    ptrs.current.delete(e.pointerId);
    const d = drag.current;
    if (ptrs.current.size) return;
    drag.current = undefined;
    sim.current?.alphaTarget(0);
    if (d?.mode === "node" && !d.moved) { [d.node.fx, d.node.fy] = d.pin; onSelect(sel.node === d.node.id ? undefined : d.node.id); }
    if (d?.mode === "pan" && !d.moved) onSelect(undefined);
  };
  const release = (n: GNode) => { if (n.id === "server") { n.fx = 0; n.fy = homeY; } else { n.fx = null; n.fy = null; } sim.current?.alpha(0.5).restart(); };
  const relayout = () => { for (const n of list) release(n); touched.current = false; const s = sim.current!; s.alpha(1); for (let i = 0; i < 300; i++) s.tick(); fit(); };
  const zoomBy = (f: number) => zoomAt(size.w / 2, size.h / 2, view.current.k * f);

  // Highlight: a selected node lights its own links; a hovered or chosen connection lights itself and its two ends.
  const focusE = edges.find((e) => e.key === focusEdge);
  const lit = new Set<string>();
  if (focusE) lit.add(focusE.a).add(focusE.b);
  else if (sel.node) { lit.add(sel.node); for (const e of edges) if (e.a === sel.node || e.b === sel.node) lit.add(e.a).add(e.b); }
  const dimming = lit.size > 0;
  const edgeLit = (e: Edge) => focusE ? e.key === focusE.key : !!sel.node && (e.a === sel.node || e.b === sel.node);
  const v = view.current;

  return <div class="ngraph" ref={host}>
    <svg ref={svg} class="ngraph-svg" width={size.w} height={size.h} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
      role="img" aria-label={`${nodes.length} nodes and ${edges.length} connections`}>
      <defs><pattern id="ngraph-grid" width={20} height={20} patternUnits="userSpaceOnUse" patternTransform={`translate(${v.x} ${v.y}) scale(${v.k})`}>
        <circle cx={1} cy={1} r={0.9} class="ngraph-dot" /></pattern></defs>
      <rect width="100%" height="100%" fill="url(#ngraph-grid)" />
      <g transform={`translate(${v.x} ${v.y}) scale(${v.k})`}>
        {edges.map((e) => {
          const a = store.current.get(e.a), b = store.current.get(e.b);
          if (a?.x == null || b?.x == null) return null;
          const on = edgeLit(e);
          return <g key={e.key} class="ngraph-edge" data-route={e.route} data-lit={on || undefined} data-dim={dimming && !on || undefined}>
            <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
            {(e.ms != null || e.route !== "direct" && e.route !== "server") && v.k > 0.55 &&
              <text x={(a.x + b.x!) / 2} y={(a.y! + b.y!) / 2 - 6}>{e.ms != null ? ms(e.ms) : ROUTE_LABEL[e.route]}</text>}
          </g>;
        })}
        {list.map((n) => n.x == null ? null : <g key={n.id} class="ngraph-node" data-node={n.id} data-kind={n.kind} transform={`translate(${n.x} ${n.y})`}
          data-sel={sel.node === n.id || undefined} data-dim={dimming && !lit.has(n.id) || undefined} data-pinned={n.id !== "server" && n.fx != null || undefined}
          tabIndex={0} role="button" aria-label={`${n.name}, ${n.detail}`} aria-pressed={sel.node === n.id}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(sel.node === n.id ? undefined : n.id); } }}
          onDblClick={() => release(n)}>
          <rect x={-n.w / 2} y={-NODE_H / 2} width={n.w} height={NODE_H} rx={4} />
          <rect class="ngraph-bar" x={-n.w / 2 + 1} y={-NODE_H / 2 + 1} width={n.w - 2} height={3} />
          <text class="ngraph-name" y={-1}>{clip(n.name)}</text>
          <text class="ngraph-detail" y={14}>{n.detail}</text>
          <title>{n.name} · {n.detail}</title>
        </g>)}
      </g>
    </svg>
    <div class="ngraph-tools">
      <IconButton icon="plus" label="Zoom in" onClick={() => zoomBy(1.25)} />
      <IconButton icon="minus" label="Zoom out" onClick={() => zoomBy(0.8)} />
      <IconButton icon="maximize" label="Fit to screen" onClick={() => { touched.current = false; fit(); }} />
      <IconButton icon="refresh" label="Re-arrange (unpins every node)" onClick={relayout} />
    </div>
    <div class="ngraph-key xs">
      <span data-route="direct">Peer-to-peer</span><span data-route="relay">Relay / mesh</span><span data-route="server">Server</span>
      <span class="faint desk-only"><Icon name="pointer" size={12} /> Drag to pin · double-click to release</span>
    </div>
  </div>;
}
