import { useEffect, useState } from "preact/hooks";
import { ago, api, fmtSize, toast, useLoad } from "./api.ts";
import { Lightbox } from "./chat/image.tsx";
import { Icon } from "./icons.tsx";
import { usePageTitle } from "./prefs.ts";
import { go, href } from "./router.ts";
import { Badge, Button, Disclosure, Empty, ErrorBox, Header, Item, Segmented, Spinner, Stat, Stats } from "./ui.tsx";

type ShareView = { ts: number; ip: string; ua: string; referer: string; city: string; region: string; country: string; countryCode: string; channel: "image" | "pixel" | "direct"; locationStatus: "pending" | "ready" | "unavailable" };
type Share = {
  id: string; url: string; directUrl: string; label: string; name: string; kind: "image" | "tracker"; mime: string; size: number; createdAt: number; expiresAt: number;
  revoked: boolean; active: boolean; views: number; pixelViews: number; directViews: number; lastView: number; log: ShareView[];
  deviceId: string; workspaceId: string; taskId: string; proposalId: string; revision: number; baseBranch: string; branch: string;
};
type Filter = "all" | "active" | "inactive";
/** One report export: the image links and view counters made for the same patch revision. Older links without a recorded source stand alone. */
type Report = { key: string; label: string; share: Share; images: Share[]; counters: Share[]; latest: number };
const statusLabel = (share: Share) => share.revoked ? "Revoked" : share.active ? "Public" : "Expired";
const statusTone = (share: Share) => share.active ? "warn" : "neutral";
const plural = (count: number, one: string, many = one + "s") => `${count} ${count === 1 ? one : many}`;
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
const branches = (share: Share) => share.baseBranch && share.branch ? `${share.baseBranch} → ${share.branch}` : share.branch || share.baseBranch;

function groupReports(shares: Share[]): Report[] {
  const reports = new Map<string, Report>();
  for (const share of shares) {
    const key = share.taskId && share.proposalId ? `${share.deviceId}/${share.taskId}/${share.proposalId}/${share.revision}` : `link:${share.id}`;
    let report = reports.get(key);
    if (!report) reports.set(key, report = { key, label: share.label || "Patch report", share, images: [], counters: [], latest: 0 });
    (share.kind === "tracker" ? report.counters : report.images).push(share);
    report.latest = Math.max(report.latest, share.createdAt);
  }
  return [...reports.values()].sort((a, b) => b.latest - a.latest);
}

function reportStatus(shares: Share[]): [string, "warn" | "neutral"] {
  if (shares.some((share) => share.active)) return ["Public", "warn"];
  return shares.every((share) => share.revoked) ? ["Revoked", "neutral"] : ["Expired", "neutral"];
}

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
  const shares = data ?? [];
  const active = shares.filter((share) => share.active);
  const reports = groupReports(shares.filter((share) => filter === "all" || (filter === "active" ? share.active : !share.active)));
  const revokeAll = async () => {
    if (!confirm("Revoke every shared link? Images stop loading, and report view counters stop counting.")) return;
    const r = await api("/api/shares/revoke", "POST", { id: "all" });
    if (r.ok) { toast("All shared links revoked"); reload(); }
    else toast(r.data?.error ?? "Could not revoke links", true);
  };

  return <>
    <Header title="Shared assets" sub="Public links made by report exports">
      {active.length > 0 && <Button sm danger onClick={revokeAll}>Revoke all</Button>}
    </Header>
    <div class="page page-left sa-page">
      {error && <ErrorBox msg={error} retry={reload} />}
      {!data && loading && <Spinner />}
      {data && <>
        <div class="sa-toolbar">
          <p class="faint small">{plural(active.length, "public link")} · {plural(shares.length - active.length, "ended link")}</p>
          <Segmented value={filter} onChange={setFilter} label="Filter shared assets" options={[["all", "All"], ["active", "Public"], ["inactive", "Ended"]]} />
        </div>
        {reports.length ? <div class="sa-reports">{reports.map((report) => <ReportCard report={report} key={report.key} />)}</div>
          : <Empty icon="image" title={shares.length ? "Nothing in this filter" : "No shared assets yet"}>
            {shares.length ? "Choose another filter to see your other links." : "Image links and report view counters appear here after you export a patch report."}
          </Empty>}
        {shares.length >= 500 && <p class="faint small">Showing the 500 most recently created links.</p>}
      </>}
    </div>
  </>;
}

function ReportCard({ report }: { report: Report }) {
  const [status, tone] = reportStatus([...report.images, ...report.counters]);
  const source = sourceHref(report.share);
  const route = branches(report.share);
  const opens = report.counters.reduce((sum, share) => sum + share.directViews, 0);
  const fetches = report.counters.reduce((sum, share) => sum + share.pixelViews, 0);
  return <article class="sa-report">
    <header class="sa-report-head">
      <div class="sa-report-main">
        <h2 class="sa-report-title">{report.label}</h2>
        <p class="sa-report-meta">{report.share.revision > 0 ? `Revision ${report.share.revision} · ` : ""}{ago(report.latest)}</p>
        {route && <p class="sa-report-route mono" title={route}>{route}</p>}
      </div>
      <div class="sa-report-end">
        <Badge tone={tone}>{status}</Badge>
        {source && <a class="btn btn-ghost btn-icon" href={source} aria-label={`Open source patch for ${report.label}`} title="Open source patch"><Icon name="external" size={18} /></a>}
      </div>
    </header>
    {report.images.length > 0 && <div class="sa-strip" aria-label="Shared images">
      {report.images.map((share) => <a class={`sa-tile${share.active ? "" : " off"}`} href={href(["shares", share.id])} key={share.id} title={share.name}>
        <span class="sa-tile-img">{share.active ? <img src={imagePath(share.id)} alt="" loading="lazy" /> : <Icon name="image" size={20} />}</span>
        <span class="sa-tile-name">{share.name}</span>
        <span class="sa-tile-meta">{share.active ? plural(share.views, "view") : statusLabel(share)}</span>
      </a>)}
    </div>}
    {report.counters.length > 0 && <Disclosure flat icon="history" title={plural(report.counters.length, "view counter")} meta={<span class="small">{plural(opens, "open")} · {plural(fetches, "fetch", "fetches")}</span>}>
      <div class="list sa-counters">
        {report.counters.map((share) => <Item href={href(["shares", share.id])} key={share.id}>
          <div class="item-main">
            <div class="item-title small">Exported {ago(share.createdAt)}</div>
            <div class="item-sub">{plural(share.directViews, "open")} · {plural(share.pixelViews, "fetch", "fetches")}{share.lastView ? ` · last ${ago(share.lastView)}` : ""}</div>
          </div>
          <div class="item-end"><Badge tone={statusTone(share)}>{statusLabel(share)}</Badge><Icon name="chevron-right" size={16} /></div>
        </Item>)}
      </div>
    </Disclosure>}
  </article>;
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
  const counter = data.kind === "tracker";
  const route = branches(data);
  const place = (view: ShareView) => view.locationStatus === "ready" ? [view.city, view.country].filter(Boolean).join(", ") || "Unknown location"
    : view.locationStatus === "pending" ? "Locating…" : "Unknown location";
  const channel = (view: ShareView) => view.channel === "direct" ? "Report opened" : view.channel === "pixel" ? "Counter fetched" : "Image viewed";
  return <>
    <Header title={counter ? "View counter" : data.name} sub={data.label} onBack={() => go(["shares"])} />
    <div class="page page-left sa-detail">
      <section class={`sa-detail-grid${counter ? " counter" : ""}`}>
        {!counter && <div class="sa-preview-card">
          {data.active
            ? <button type="button" class="sa-preview" onClick={() => setBig(true)} aria-label={`Enlarge ${data.name}`}><img src={imagePath(data.id)} alt={data.name} /></button>
            : <div class="sa-preview sa-preview-off"><Icon name="image" size={36} /><span>{statusLabel(data)} · preview unavailable</span></div>}
        </div>}
        <div class="sa-side stack">
          <Stats>
            {counter ? <>
              <Stat label="Report opens">{data.directViews}</Stat>
              <Stat label="Counter fetches">{data.pixelViews}</Stat>
            </> : <>
              <Stat label="Views">{data.views}</Stat>
              <Stat label="Size">{fmtSize(data.size)}</Stat>
            </>}
            <Stat label="Last activity">{data.lastView ? ago(data.lastView) : "None"}</Stat>
            <Stat label={data.active ? "Expires" : "Status"}>{data.active ? new Date(data.expiresAt).toLocaleDateString() : statusLabel(data)}</Stat>
          </Stats>
          <section class="sa-info">
            <div class="sa-info-head">
              <Badge tone={statusTone(data)}>{statusLabel(data)}</Badge>
              <span class="faint small" title={new Date(data.createdAt).toLocaleString()}>Created {new Date(data.createdAt).toLocaleDateString()}</span>
            </div>
            {counter && <p class="faint small">Report opens come from the direct link. Counter fetches come from the hidden image and may be a host proxy.</p>}
            {data.active && <div class="sa-actions">
              {counter ? <>
                <Button sm icon="copy" onClick={() => copy(data.directUrl, "Report link")}>Copy report link</Button>
                <Button sm ghost icon="copy" onClick={() => copy(data.url, "Counter image URL")}>Copy image URL</Button>
              </> : <>
                <Button sm icon="copy" onClick={() => copy(data.url, "Public link")}>Copy link</Button>
                <a class="btn btn-sm" href={data.url} target="_blank" rel="noreferrer">Open <Icon name="external" size={14} /></a>
              </>}
              <Button sm danger disabled={busy} onClick={revoke}>Revoke</Button>
            </div>}
          </section>
          <section class="sa-info">
            <h2 class="eyebrow">Source patch</h2>
            <p class="sa-source-title">{data.label || "Patch report"}</p>
            {(data.revision > 0 || route) && <p class="faint small">{data.revision > 0 ? `Revision ${data.revision}` : ""}{data.revision > 0 && route ? " · " : ""}{route && <span class="mono">{route}</span>}</p>}
            {source ? <a class="btn btn-sm sa-source-link" href={source}>Open source patch <Icon name="external" size={14} /></a>
              : <p class="faint xs">Source details were not recorded for this older link.</p>}
          </section>
        </div>
      </section>
      <Disclosure title="View history" meta={<span class="small">{data.views}</span>} defaultOpen={data.log.length > 0}>
        {!data.log.length ? <p class="faint small">{counter ? "Nobody has opened this report yet." : "Nobody has opened this public link yet."}</p> : <div class="sa-log">
          {data.log.map((view, i) => <div class="sa-log-row" key={i}>
            <div class="sa-log-main">
              <div class="sa-log-title">{place(view)}{view.countryCode && view.locationStatus === "ready" ? <span class="faint"> · {view.countryCode}</span> : null}</div>
              <div class="sa-log-sub">{channel(view)} · <span class="mono">{view.ip || "unknown IP"}</span> · {shortUa(view.ua)}{view.referer ? ` · via ${host(view.referer)}` : ""}</div>
            </div>
            <time class="sa-log-time" title={new Date(view.ts).toLocaleString()}>{ago(view.ts)}</time>
          </div>)}
          {data.views > data.log.length && <p class="faint xs">Showing the latest {data.log.length} of {data.views}.</p>}
        </div>}
        <p class="sa-geo-note faint xs">Locations are approximate and come from <a href="https://ipwho.is/documentation" target="_blank" rel="noreferrer">ipwho.is</a>, which receives the IP address. Proxies, VPNs and privacy relays can show their own address instead of the reader's.</p>
      </Disclosure>
    </div>
    {big && data.active && <Lightbox src={imagePath(data.id)} alt={data.name} onClose={() => setBig(false)} />}
  </>;
}
