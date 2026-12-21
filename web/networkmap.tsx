import { useEffect, useRef, useState } from "preact/hooks";
import { api, rpc } from "./api.ts";
import type { Device } from "./devices.tsx";
import { href } from "./router.ts";
import { onRtcChange, rtcRoute } from "./rtcrpc.ts";
import { Button, Sheet } from "./ui.tsx";

type Link = { id: string; name: string; via: string[]; transport: string; signaling: string; ms: number | null };
type Browser = { id: string; name: string; tabs: number; current: boolean };
type Point = { x: number; y: number };
type Vertex = Point & { id: string; title: string; sub: string; color: string };
const origin = { x: 0, y: 0 };
const mesh = "var(--accent)";
const rtc = "var(--ok, #29bb94)";
const server = "var(--text-2)";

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

export function NetworkMap({ devices, close }: { devices: Device[]; close: () => void }) {
  const online = devices.filter(d => d.online);
  const browsers = usePoll("browsers", async () => {
    const result = await api<Browser[]>("/api/network/browsers");
    if (!result.ok) throw Error();
    return result.data;
  });
  const links = usePoll(JSON.stringify(online.map(d => d.id)), async () =>
    new Map(await Promise.all(online.map(async d =>
      [d.id, await rpc<Link[]>(d.id, "network.status").catch(() => null)] as const))));
  const [, tick] = useState(0);
  useEffect(() => onRtcChange(() => tick(n => n + 1)), []);
  const [pan, setPan] = useState(origin);
  const [zoom, setZoom] = useState(1);
  const [positions, setPositions] = useState(new Map<string, Point>());
  const drag = useRef<{ pointer: number; id?: string; offset: Point } | undefined>(undefined);
  const width = Math.max(2.4, browsers?.length ?? 0, online.length) * 158;
  const height = 380;
  const nodes = new Map<string, Vertex>();
  function add(id: string, title: string, sub: string, color: string, x: number, y: number) {
    const node = { id, title, sub, color, x, y, ...positions.get(id) };
    nodes.set(id, node);
    return node;
  }
  const hub = add("server", "Doroko", "Server", server, 0, 0);
  const rowX = (index: number, count: number) => (index - (count - 1) / 2) * 158;
  const clients = browsers?.map((b, i) => add(b.id, b.name + (b.current ? " · You" : ""),
    b.tabs + (b.tabs === 1 ? " tab" : " tabs"), b.current ? rtc : server, rowX(i, browsers.length), -127));
  const me = clients?.[browsers?.findIndex(b => b.current) ?? -1];
  const machines = online.map((d, i) => add(d.id, d.name, d.os + " · Online", mesh, rowX(i, online.length), 120));
  const edges = [];
  const details = [];
  const names = new Map(devices.map(d => [d.id, d.name]));
  const seen = new Set<string>();
  for (const node of nodes.values()) {
    if (node === hub) continue;
    edges.push(<line x1={hub.x} y1={hub.y} x2={node.x} y2={node.y} stroke={server} opacity=".6" strokeDasharray="5 5" />);
  }
  for (const [i, source] of machines.entries()) {
    const route = rtcRoute(source.id);
    if (me && route && route !== "connecting") {
      const bend = source.x <= 0 ? -155 : 155;
      edges.push(<path d={`M${me.x},${me.y} Q${bend * 2},0 ${source.x},${source.y}`} stroke={rtc} fill="none" />);
      details.push(<div style={{ color: rtc }}>This tab → {source.title} · {route === "relay" ? "TURN relay" : "Direct WebRTC"}</div>);
    }
    const outgoing = links?.get(source.id);
    if (!outgoing?.length) details.push(<div>{source.title} · {outgoing === undefined ? "Checking…" : outgoing === null ? "Status unavailable" : "No outgoing mesh links"}</div>);
    for (const link of outgoing ?? []) {
      // A relayed route is listed below. Only draw confirmed direct mesh hops.
      const target = link.via.length ? undefined : nodes.get(link.id);
      const pair = JSON.stringify([source.id, link.id].sort());
      if (target && !seen.has(pair)) {
        seen.add(pair);
        const depth = Math.abs(i - machines.indexOf(target)) * 45 + 38;
        edges.push(<path d={`M${source.x},${source.y} Q${(source.x + target.x)/2},${Math.max(source.y,target.y) + depth} ${target.x},${target.y}`} stroke={mesh} fill="none" />);
      }
      details.push(<div class="row">
        <div class="grow"><strong>{[source.title, ...link.via.map(id => names.get(id) ?? id), names.get(link.id) ?? link.name].join(" → ")}</strong>
          <div class="small">{link.transport} · Setup via {link.signaling}</div></div>
        <span>{link.ms == null ? "Awaiting ping" : link.ms === 0 ? "<1 ms" : link.ms + " ms"}</span>
      </div>);
    }
  }
  function scale(factor: number) {
    setZoom(z => Math.max(.25, Math.min(12, z * factor)));
  }
  return <Sheet title="Network map" large scrollable onClose={close}>
    <div class="stack tight">
      <div class="cluster">
        <span class="small grow">{online.length}/{devices.length} devices online · {browsers == null ? browsers === null ? "Browser status unavailable" : "Checking browsers…" : browsers.length + (browsers.length === 1 ? " browser" : " browsers")}</span>
        <Button sm aria-label="Zoom out" onClick={() => scale(.8)}>−</Button>
        <Button sm aria-label="Zoom in" onClick={() => scale(1.25)}>+</Button>
        <Button sm onClick={() => { setPan(origin); setZoom(1); setPositions(new Map()); }}>Reset</Button>
      </div>
      <svg viewBox={`${pan.x-width/zoom/2} ${pan.y-height/zoom/2} ${width/zoom} ${height/zoom}`}
        aria-label="Drag nodes to arrange them or drag the background to pan"
        style={{ width: "100%", height: "clamp(250px, 45dvh, 420px)", touchAction: "none", cursor: "grab", userSelect: "none",
          border: "1px solid var(--border)", borderRadius: 10, background: "radial-gradient(var(--border) 1px, transparent 1px) 0 0 / 18px 18px" }}
        onWheel={e => { e.preventDefault(); scale(e.deltaY < 0 ? 1.1 : 1/1.1); }}
        onPointerDown={e => {
          if (drag.current || e.button !== 0) return;
          const svg = e.currentTarget;
          const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM()!.inverse());
          const node = nodes.get((e.target as Element).closest("[data-node]")?.getAttribute("data-node") ?? "");
          svg.setPointerCapture(e.pointerId);
          drag.current = { pointer: e.pointerId, id: node?.id, offset: node ? { x: node.x-p.x, y: node.y-p.y } : p };
        }}
        onLostPointerCapture={e => { if (drag.current?.pointer === e.pointerId) drag.current = undefined; }}
        onPointerMove={e => {
          const d = drag.current;
          if (!d || d.pointer !== e.pointerId) return;
          const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(e.currentTarget.getScreenCTM()!.inverse());
          if (d.id) setPositions(new Map(positions).set(d.id, { x: p.x+d.offset.x, y: p.y+d.offset.y }));
          else setPan({ x: pan.x+d.offset.x-p.x, y: pan.y+d.offset.y-p.y });
        }}>
        <g strokeWidth="2">{edges}</g>
        {[...nodes.values()].map(n => <g key={n.id} data-node={n.id} transform={`translate(${n.x} ${n.y})`} textAnchor="middle">
          <title>{n.title} · {n.sub}</title>
          <rect x="-69" y="-28" width="138" height="56" rx="11" fill="var(--surface-2)" stroke={n.color} />
          <text y="-4" fontSize="14" fontWeight="600" fill="var(--text)">{n.title.length > 15 ? n.title.slice(0,14)+"…" : n.title}</text>
          <text y="15" fontSize="12" fill={n.color}>{n.sub}</text>
        </g>)}
      </svg>
      <div class="cluster small"><span>┄ Server</span><span style={{ color: mesh }}>━ Mesh</span><span style={{ color: rtc }}>━ This tab’s WebRTC</span></div>
      <div class="small">Drag nodes or pan the map · Refreshes every 10s</div>
      {details}
      <div class="cluster">{online.map(d => <a href={href(["d", d.id])} onClick={close}>{d.name} ↗</a>)}</div>
    </div>
  </Sheet>;
}
