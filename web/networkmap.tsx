import { useEffect, useState } from "preact/hooks";
import { rpc } from "./api.ts";
import type { Device } from "./devices.tsx";
import { href } from "./router.ts";

type Link = { id: string; name: string; via: string[]; transport: string; signaling: string; ms: number | null };

function Branch({ source, names }: { source: Device; names: Map<string, string> }) {
  const [links, setLinks] = useState<Link[] | null>();
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!document.hidden) {
        const result = await rpc<Link[]>(source.id, "network.status").catch(() => null);
        if (stopped) return;
        setLinks(result);
      }
      timer = setTimeout(poll, 10000);
    }
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [source.id]);

  return <div style={{ padding: "12px 0", borderTop: "1px solid var(--border)", overflowWrap: "anywhere" }}>
    <div class="cluster">
      <a href={href(["d", source.id])}><strong>{source.name}</strong></a>
      <span class="small">{links === undefined ? "Checking…" : links === null ? "Network status unavailable" :
        links.length ? `${links.length} outgoing` : "No outgoing links"}</span>
    </div>
    {links?.map((link, i) => (
      <div key={link.id} style={{ display: "flex", marginLeft: 8 }}>
        <div style={{ width: 24, flexShrink: 0, position: "relative" }}>
          <div style={{ height: "50%", borderLeft: "2px solid var(--accent)", borderBottom: "2px solid var(--accent)", borderBottomLeftRadius: 9 }} />
          {i + 1 < links.length && <div style={{ position: "absolute", inset: "40% 0 0", borderLeft: "2px solid var(--accent)" }} />}
        </div>
        <div class="grow" style={{ marginTop: 6, background: "var(--accent-soft)", borderRadius: 10, padding: "8px 12px", minWidth: 0 }}>
          <div class="row">
            <strong class="grow">{link.via.map(id => (names.get(id) ?? id) + " → ")}{names.get(link.id) ?? link.name}</strong>
            <span style={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>{link.ms == null ? "Awaiting ping" : link.ms === 0 ? "<1 ms" : link.ms + " ms"}</span>
          </div>
          <div class="small">{link.transport} · Setup via {link.signaling}</div>
        </div>
      </div>
    ))}
  </div>;
}

export function NetworkMap({ devices }: { devices: Device[] }) {
  const names = new Map(devices.map(d => [d.id, d.name]));
  const online = devices.filter(d => d.online);
  return <section class="card stack" style={{ marginBottom: 16 }}>
    <div class="row"><div class="card-title grow">Network map</div><span class="small">{online.length} of {devices.length} online</span></div>
    <div class="small">{online.length ? "Outgoing mesh links by device · Refreshes every 10s · Round-trip ping every 15s" : "No online devices to query."}</div>
    {online.map(source => <Branch key={source.id} source={source} names={names} />)}
  </section>;
}
