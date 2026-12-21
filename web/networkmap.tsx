import { useEffect, useState } from "preact/hooks";
import { api, rpc } from "./api.ts";
import type { Device } from "./devices.tsx";
import { href } from "./router.ts";
import { nameBrowser } from "./live.ts";
import type { BrowserRoute } from "../shared/protocol.ts";
import { Sheet } from "./ui.tsx";

type Link = { id: string; name: string; via: string[]; transport: string; signaling: string; ms: number | null };
type Browser = { id: string; name: string; tabs: number; current: boolean; routes?: BrowserRoute[] };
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
  const current = browsers?.find(b => b.current);
  const [alias, setAlias] = useState<{ id: string; name: string }>();
  const [error, setError] = useState("");
  const nodes = new Map<string, { name: string; detail: string; device?: string }>();
  nodes.set("server", { name: "Doroko", detail: "Server" });
  for (const b of browsers ?? []) {
    nodes.set("b:" + b.id, {
      name: alias?.id === b.id ? alias.name : b.name,
      detail: (b.current ? "You · " : "") + b.tabs + (b.tabs === 1 ? " tab" : " tabs") + " · " + b.id.slice(0, 5),
    });
  }
  for (const d of online) nodes.set("d:" + d.id, { name: d.name, detail: d.os, device: d.id });
  const edges = new Map<string, { a: string; b: string; kind: string; labels: Set<string> }>();
  function connect(a: string, b: string, kind: string, label: string) {
    if (a === b || !nodes.has(a) || !nodes.has(b)) return;
    const key = JSON.stringify([a,b].sort());
    const edge = edges.get(key) ?? { a, b, kind, labels: new Set<string>() };
    if (edge.kind !== kind) edge.kind = "mixed";
    edge.labels.add(label);
    edges.set(key, edge);
  }
  for (const id of nodes.keys()) connect("server", id, "server", "Server");
  for (const b of browsers ?? []) for (const r of b.routes ?? []) {
    connect("b:" + b.id, "d:" + r.dev, r.kind,
      r.kind === "direct" ? "Direct" : r.kind === "relay" ? "TURN relay" : "Checking route…");
  }
  const mesh = new Set<string>();
  const name = (id: string) => nodes.get(id)?.name ?? id.slice(2);
  for (const [source, routes] of links ?? []) for (const r of routes ?? []) {
    const path = [source, ...r.via, r.id].map(id => "d:" + id);
    const latency = r.ms == null ? "Awaiting ping" : r.ms === 0 ? "<1 ms" : r.ms + " ms";
    if (r.via.length) mesh.add(path.map(name).join(" → ") + " · " + latency);
    for (let i = 1; i < path.length; i++) {
      connect(path[i-1]!, path[i]!, "peer", r.via.length ? "Mesh hop" :
        r.transport + " · " + name(path[0]!) + " → " + latency + " · Setup via " + r.signaling);
    }
  }
  const width = Math.max(286, nodes.size * 45);
  const height = nodes.size < 2 ? 80 : width + 26;
  const points = new Map([...nodes.keys()].map((id, i) => {
    const angle = i * 2 * Math.PI / nodes.size;
    return [id, { x: width / 2 + (width / 2 - 56) * Math.sin(angle),
      y: height / 2 - (height / 2 - 38) * Math.cos(angle) }];
  }));
  const offline = devices.filter(d => !d.online);
  const unavailable = online.filter(d => links?.get(d.id) === null);
  return <Sheet title="Network map" large scrollable onClose={close}>
    <div class="network">
      <div class="cluster"><strong class="grow">{online.length} of {devices.length} devices online</strong>
        <span class="small">Updates every 10s</span></div>
      <section class="net-stage">
        <h3>{nodes.size} nodes · {edges.size} links</h3>
        <div class="net-scroll">
          <div class="net-graph" style={{ minWidth: width, height }}>
            <svg aria-hidden="true">
              {[...edges].map(([key, edge]) => {
                const a = points.get(edge.a)!, b = points.get(edge.b)!;
                return <line key={key} data-route={edge.kind} x1={a.x/width*100+"%"} y1={a.y}
                  x2={b.x/width*100+"%"} y2={b.y} stroke="currentColor"/>;
              })}
            </svg>
            {[...nodes].map(([id, node]) => {
              const point = points.get(id)!;
              return <a key={id} class="net-node" data-kind={id === "server" ? "server" : node.device ? "device" : "browser"} style={{ left: point.x/width*100+"%", top: point.y }}
                href={node.device ? href(["d", node.device]) : undefined} onClick={node.device ? close : undefined}
                title={node.name + " · " + node.detail}>
                <strong>{node.name}</strong><span>{node.detail}</span>
              </a>;
            })}
          </div>
        </div>
        <div class="net-key small"><span data-route="server">Server</span><span data-route="direct">Peer</span>
          <span data-route="relay">TURN relay</span></div>
      </section>
      <section class="net-routes">
        <h3>Routes</h3>
        {browsers == null && <p class="small">{browsers === null ? "Browser status unavailable" : "Checking browsers…"}</p>}
        {links == null && <p class="small">{links === null ? "Routes unavailable" : "Checking routes…"}</p>}
        {!!unavailable.length && <p class="small">Routes unavailable · {unavailable.map(d => d.name).join(", ")}</p>}
        {links && browsers && ![...edges.values()].some(e => e.kind !== "server") && <p class="small">No peer routes reported</p>}
        {[...edges].filter(([,e]) => e.kind !== "server").map(([key,e]) =>
          <div class="net-row" key={key}><strong>{name(e.a)} ↔ {name(e.b)}</strong>
            <div class="small">{[...e.labels].join(" / ")}</div></div>)}
        {[...mesh].map(route => <div class="net-row small" key={route}>{route}</div>)}
        {!!offline.length && <p class="small">Offline · {offline.map(d => d.name).join(", ")}</p>}
      </section>
      {current && <form key={current.id} onSubmit={e => {
        e.preventDefault();
        const value = String(new FormData(e.currentTarget).get("name")).trim();
        if (!value) return;
        try {
          nameBrowser(current.id, value);
          setAlias({ id: current.id, name: value });
          setError("");
        } catch { setError("Could not save this name in browser storage."); }
      }}>
        <label for="browser-name">This browser’s map name</label>
        <div class="cluster"><input class="grow" id="browser-name" name="name" required maxLength={64} defaultValue={current.name}/>
          <button class="btn btn-primary" type="submit">Save</button></div>
        {error && <p role="alert">{error}</p>}
      </form>}
    </div>
  </Sheet>;
}
