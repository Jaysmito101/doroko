import { useEffect, useState } from "preact/hooks";
import { ago, api, fmtSize, toast, useLoad } from "./api.ts";
import { Lightbox } from "./chat/image.tsx";
import { Icon } from "./icons.tsx";
import { usePageTitle } from "./prefs.ts";
import { go, href } from "./router.ts";
import { Badge, Button, Disclosure, Empty, ErrorBox, Header, Segmented, Spinner } from "./ui.tsx";

type ShareView = { ts: number; ip: string; ua: string; referer: string; city: string; region: string; country: string; countryCode: string; channel: "image" | "pixel" | "direct"; locationStatus: "pending" | "ready" | "unavailable" };
type Share = {
  id: string; url: string; directUrl: string; label: string; name: string; kind: "image" | "tracker"; mime: string; size: number; createdAt: number; expiresAt: number;
  revoked: boolean; active: boolean; views: number; pixelViews: number; directViews: number; lastView: number; log: ShareView[];
  deviceId: string; workspaceId: string; taskId: string; proposalId: string; revision: number; baseBranch: string; branch: string;
};
type Filter = "all" | "active" | "inactive";
const agoText = (time: number) => ago(time) === "just now" ? "just now" : `${ago(time)} ago`;
const statusLabel = (share: Share) => share.revoked ? "Revoked" : share.active ? "Public" : "Expired";
const statusTone = (share: Share) => share.revoked ? "neutral" : share.active ? "warn" : "neutral";
const imagePath = (id: string) => `/api/shares/${id}/image`;
const host = (url: string) => { try { return new URL(url).host; } catch { return url; } };
const shortUa = (ua: string) => {
  const browser = /(Edg|Chrome|Firefox|Safari)\//.exec(ua)?.[1] ?? "Browser";
  const os = /(Windows|Android|iPhone|iPad|Mac OS X|Linux)/.exec(ua)?.[1] ?? "";
  return `${browser === "Edg" ? "Edge" : browser}${os ? " on " + os.replace("Mac OS X", "macOS") : ""}`;
};
const sourceHref = (share: Share) => share.workspaceId && share.taskId && share.proposalId
  ? href(["d", share.deviceId, "w", share.workspaceId, "agent", "continuous", "patch", share.taskId, share.proposalId], { rev: String(share.revision) })
  : "";

async function loadShares() {
  const r = await api<Share[]>("/api/shares");
  if (!r.ok) throw new Error("failed to load shared assets");
  return r.data;
}

export function SharedAssetsPage({ id }: { id?: string }) {
  usePageTitle(id ? "Shared asset" : "Shared assets");
  return id ? <AssetDetail key={id} id={id} /> : <AssetList />;
}

function AssetList() {
  const { data, error, loading, reload } = useLoad(loadShares, []);
  const [filter, setFilter] = useState<Filter>("all");
  const active = (data ?? []).filter((share) => share.active);
  const visible = (data ?? []).filter((share) => filter === "all" || (filter === "active" ? share.active : !share.active));
  const revokeAll = async () => {
    if (!confirm("Revoke every shared link? Images stop loading, and report trackers stop counting views.")) return;
    const r = await api("/api/shares/revoke", "POST", { id: "all" });
    if (r.ok) { toast("All shared links revoked"); reload(); }
    else toast(r.data?.error ?? "Could not revoke links", true);
  };

  return <>
    <Header title="Shared assets" sub="Images and report view trackers">
      {active.length > 0 && <Button sm danger onClick={revokeAll}>Revoke all</Button>}
    </Header>
    <div class="page page-left sa-page">
      {error && <ErrorBox msg={error} retry={reload} />}
      {!data && loading && <Spinner />}
      {data && <>
        <div class="sa-toolbar">
          <p class="faint small">{data.length} saved · {active.length} active public link{active.length === 1 ? "" : "s"}</p>
          <Segmented value={filter} onChange={setFilter} label="Filter shared assets" options={[["all", "All"], ["active", "Active"], ["inactive", "Expired or revoked"]]} />
        </div>
        {visible.length ? <div class="sa-grid">
          {visible.map((share) => <a class="sa-card" href={href(["shares", share.id])} key={share.id}>
            <div class="sa-thumb">
              {share.kind === "tracker" ? <div class="sa-tracker-thumb"><Icon name="history" size={30} /><span>Report view tracker</span></div>
                : share.active ? <img src={imagePath(share.id)} alt="" loading="lazy" /> : <Icon name="image" size={30} />}
              <Badge tone={share.kind === "tracker" ? "accent" : statusTone(share)}>{share.kind === "tracker" ? `Tracker · ${statusLabel(share)}` : statusLabel(share)}</Badge>
            </div>
            <div class="sa-card-body">
              <div class="sa-card-title">{share.kind === "tracker" ? "Report view tracker" : share.name}</div>
              <div class="sa-card-source">{share.label}</div>
              <div class="sa-card-meta">{share.kind === "tracker" ? `${share.directViews} direct opens · ${share.pixelViews} image fetches` : `${share.views} view${share.views === 1 ? "" : "s"}`} · {share.baseBranch ? `from ${share.baseBranch}` : "branch not recorded"}</div>
            </div>
          </a>)}
        </div> : <Empty icon="image" title={data.length ? "No assets in this filter" : "No shared assets yet"}>
          {data.length ? "Choose another status to see your other assets." : "Linked images and report trackers appear here after an export."}
        </Empty>}
        {data.length >= 500 && <p class="faint small">Showing the 500 most recently created links.</p>}
      </>}
    </div>
  </>;
}

function AssetDetail({ id }: { id: string }) {
  const { data, error, loading, reload } = useLoad(async () => {
    const r = await api<Share>(`/api/shares/${id}`);
    if (!r.ok) throw new Error("shared asset not found");
    return r.data;
  }, [id]);
  const [big, setBig] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!data?.log.some((view) => view.locationStatus === "pending")) return;
    const timer = setTimeout(() => { void reload(); }, 1800);
    return () => clearTimeout(timer);
  }, [data?.log]);
  const copy = async (url: string, label: string) => {
    if (!url) return;
    try { await navigator.clipboard.writeText(url); toast(`${label} copied`); }
    catch { toast("Could not copy the link", true); }
  };
  const revoke = async () => {
    if (!data || !confirm(data.kind === "tracker" ? "Revoke this tracker? It will stop counting future report views." : "Revoke this link? The image stops loading wherever it was pasted.")) return;
    setBusy(true);
    const r = await api("/api/shares/revoke", "POST", { id: data.id });
    setBusy(false);
    if (r.ok) { toast("Link revoked"); reload(); }
    else toast(r.data?.error ?? "Could not revoke link", true);
  };

  if (error) return <>
    <Header title="Shared asset" onBack={() => go(["shares"])} />
    <div class="page page-left sa-detail"><ErrorBox msg={error} retry={reload} /></div>
  </>;
  if (!data) return <>
    <Header title="Shared asset" onBack={() => go(["shares"])} />
    {loading && <Spinner />}
  </>;

  const source = sourceHref(data);
  return <>
    <Header title={data.name} sub={data.label} onBack={() => go(["shares"])} />
    <div class="page page-left sa-detail">
      <section class="sa-detail-grid">
        <div class="sa-preview-card">
          {data.kind === "tracker"
            ? <div class="sa-preview sa-preview-tracker"><Icon name="history" size={38} /><b>Report view tracker</b><span class="faint small">Image fetches can come from a host proxy. Direct link opens record the reader request.</span></div>
            : data.active
            ? <button type="button" class="sa-preview" onClick={() => setBig(true)} aria-label={`Enlarge ${data.name}`}><img src={imagePath(data.id)} alt={data.name} /></button>
            : <div class="sa-preview sa-preview-off"><Icon name="image" size={42} /><span>{statusLabel(data)} asset preview unavailable</span></div>}
          <div class="sa-actions">
            {data.active && <>
              {data.kind === "tracker" ? <>
                <Button onClick={() => copy(data.directUrl, "Direct tracking link")} icon="copy">Copy direct tracking link</Button>
                <Button ghost onClick={() => copy(data.url, "Image tracker URL")} icon="copy">Copy image tracker URL</Button>
              </> : <Button onClick={() => copy(data.url, "Public link")} icon="copy">Copy public link</Button>}
              {data.kind === "image" && <a class="btn" href={data.url} target="_blank" rel="noreferrer">Open public link <Icon name="external" size={15} /></a>}
              <Button danger disabled={busy} onClick={revoke}>Revoke</Button>
            </>}
          </div>
        </div>
        <div class="sa-side stack">
          <section class="sa-info">
            <div class="cluster"><Badge tone={data.kind === "tracker" ? "accent" : statusTone(data)}>{data.kind === "tracker" ? `Tracker · ${statusLabel(data)}` : statusLabel(data)}</Badge><span class="faint small">{data.kind === "tracker" ? "Image and direct link tracking" : `${data.mime} · ${fmtSize(data.size)}`}</span></div>
            <dl class="sa-facts">
              {data.kind === "tracker" ? <>
                <div><dt>Direct opens</dt><dd>{data.directViews}</dd></div>
                <div><dt>Image fetches</dt><dd>{data.pixelViews}</dd></div>
              </> : <div><dt>Views</dt><dd>{data.views}</dd></div>}
              {data.lastView > 0 && <div><dt>Last activity</dt><dd>{agoText(data.lastView)}</dd></div>}
              <div><dt>Created</dt><dd title={new Date(data.createdAt).toLocaleString()}>{new Date(data.createdAt).toLocaleDateString()}</dd></div>
              <div><dt>Expires</dt><dd>{data.active ? new Date(data.expiresAt).toLocaleDateString() : statusLabel(data)}</dd></div>
            </dl>
          </section>
          <section class="sa-info">
            <h2 class="eyebrow">Source patch</h2>
            <p class="sa-source-title">{data.label || "Patch report"}</p>
            {data.baseBranch && <p class="small">Based on <code>{data.baseBranch}</code></p>}
            {data.branch && <p class="small">Approved as <code>{data.branch}</code></p>}
            {data.revision > 0 && <p class="faint small">Revision {data.revision}</p>}
            {source ? <a class="btn sa-source-link" href={source}>Open source patch <Icon name="external" size={15} /></a>
              : <p class="faint xs">Source details were not recorded for this older link.</p>}
          </section>
        </div>
      </section>
      <Disclosure title="View history" meta={<span class="small">{data.views}</span>} defaultOpen>
        {!data.log.length ? <p class="faint small">{data.kind === "tracker" ? "This export tracker has not recorded activity yet." : "Nobody has opened this public link yet."}</p> : <div class="list sa-log">
          {data.log.map((view, i) => <div class="item" key={i}>
            <div class="item-main">
              <div class="item-title mono small">{view.ip || "unknown address"}</div>
              <div class="item-sub">
                {view.channel === "direct" ? "Direct report link open" : view.channel === "pixel" ? "Image tracker fetch (may be a host proxy)" : "Image link open"}
                {view.locationStatus === "ready" && [view.city, view.region, view.country].filter(Boolean).join(", ")
                  ? ` · Approx. IP location: ${[view.city, view.region, view.country].filter(Boolean).join(", ")}${view.countryCode ? ` (${view.countryCode})` : ""}`
                  : view.locationStatus === "pending" ? " · Looking up approximate IP location…" : " · IP location unavailable"}
                {` · ${shortUa(view.ua)}${view.referer ? ` · from ${host(view.referer)}` : ""}`}
              </div>
            </div>
            <div class="item-end" title={new Date(view.ts).toLocaleString()}>{agoText(view.ts)}</div>
          </div>)}
          {data.views > data.log.length && <p class="sa-log-more faint xs">Showing the latest {data.log.length} of {data.views} views.</p>}
        </div>}
        <p class="sa-geo-note faint xs">The image counter can be fetched by a host proxy and may show its IP instead of a reader’s. Direct link opens show the IP that reached this server; VPNs, privacy relays, and your reverse proxy can still affect it. Approximate locations use <a href="https://ipwho.is/documentation" target="_blank" rel="noreferrer">ipwho.is</a>, which receives the IP address.</p>
      </Disclosure>
    </div>
    {big && data.active && <Lightbox src={imagePath(data.id)} alt={data.name} onClose={() => setBig(false)} />}
  </>;
}
