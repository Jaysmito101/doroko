import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { rpc, useLoad } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";
import { Badge, Button, ErrorBox, Notice, Spinner } from "./ui.tsx";

type Place = { name: string; path: string; kind: "home" | "folder" | "root" | "drive"; available: boolean; hint?: string; detail?: string };
type Dir = { name: string; path: string; isGit: boolean };
type Browse = {
  path: string; places?: Place[]; parent: string | null; crumbs: { name: string; path: string }[];
  dirs: Dir[]; truncated: boolean; canSelect: boolean; isGit: boolean; legacy?: boolean;
};

/** Daemons older than protocol 2 answer ws.browse with just {path, parent, dirs} (their home folder). Adapt that shape. */
function normalize(d: any): Browse {
  if (d && (d.places || d.crumbs)) return d as Browse;
  return { path: d.path, parent: d.parent ?? null, crumbs: [{ name: d.path, path: d.path }], dirs: d.dirs ?? [], truncated: false, canSelect: true, isGit: false, legacy: true };
}

const PLACE_ICON: Record<Place["kind"], IconName> = { home: "home", folder: "folder", root: "folder", drive: "drive" };

/**
 * Reusable folder browser for a device. Starts at "Places" (home, quick folders, allowed roots and, on Windows,
 * every drive letter), then navigates folders with breadcrumbs, a name filter and a hidden-folders toggle.
 * It only lists what the device's policy allows; `onChoose` receives an absolute path on the device.
 */
export function FolderBrowser({ devId, onChoose, actionLabel = "Use this folder", busy }: {
  devId: string; onChoose: (path: string) => void; actionLabel?: string; busy?: boolean;
}) {
  const [path, setPath] = useState("");
  const [hidden, setHidden] = useState(false);
  const [filter, setFilter] = useState("");
  const { data, error, loading, reload } = useLoad(async () => normalize(await rpc<any>(devId, "ws.browse", { path, hidden })), [devId, path, hidden]);
  const listRef = useRef<HTMLDivElement>(null);

  const go = (p: string) => { setPath(p); setFilter(""); };
  useEffect(() => { listRef.current?.scrollTo({ top: 0 }); }, [path]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? (data?.dirs ?? []).filter((d) => d.name.toLowerCase().includes(q)) : data?.dirs ?? [];
  }, [data, filter]);

  const atPlaces = path === "" && !!data?.places; // an older daemon has no Places view: it lists the home folder directly
  const current = data && !atPlaces ? data.crumbs.at(-1) : null;

  return (
    <div class="fb">
      <nav class="fb-crumbs" aria-label="Location">
        <button type="button" class={"crumb" + (atPlaces ? " crumb-on" : "")} onClick={() => go("")}><Icon name="monitor" size={14} />Places</button>
        {data && !atPlaces && data.crumbs.map((c, i) => (
          <span class="crumb-wrap" key={c.path}>
            <Icon name="chevron-right" size={12} class="faint" />
            <button type="button" class={"crumb" + (i === data.crumbs.length - 1 ? " crumb-on" : "")} onClick={() => go(c.path)}>{c.name}</button>
          </span>
        ))}
      </nav>

      {data?.legacy && <Notice tone="warn">This device runs an older daemon, so drives, breadcrumbs and the hidden-folder toggle are unavailable. Update it with <code>doroko update</code> on the device, or use <b>Update</b> on the device page.</Notice>}

      {!atPlaces && (
        <div class="fb-tools">
          <input type="search" aria-label="Filter folders" placeholder="Filter folders" value={filter} autocapitalize="none" autocorrect="off"
            onInput={(e) => setFilter((e.target as HTMLInputElement).value)} />
          {!data?.legacy && <Button sm ghost class={hidden ? "btn-on" : ""} aria-pressed={hidden} onClick={() => setHidden(!hidden)}>{hidden ? "Hide hidden" : "Show hidden"}</Button>}
        </div>
      )}

      <div class="fb-list" ref={listRef}>
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data && <Spinner />}

        {data && atPlaces && <PlacesView places={data.places ?? []} onOpen={go} />}

        {data && !atPlaces && (
          <div class="list">
            {(data.parent || !data.legacy) && (
              <button type="button" class="item" onClick={() => go(data.parent ?? "")}>
                <span class="item-lead"><Icon name="chevron-left" size={16} />{data.parent ? "Parent folder" : "All places"}</span>
              </button>
            )}
            {shown.map((d) => (
              <div class="item" key={d.path}>
                <button type="button" class="item-link" onClick={() => go(d.path)}>
                  <span class="item-lead"><Icon name="folder" size={16} /><span class="truncate">{d.name}</span>{d.isGit && <Badge tone="accent">git</Badge>}</span>
                  <Icon name="chevron-right" size={16} class="faint" />
                </button>
                {d.isGit && <Button sm disabled={busy} onClick={() => onChoose(d.path)}>Add</Button>}
              </div>
            ))}
            {shown.length === 0 && <p class="faint small pad">{filter ? "No folders match." : "No subfolders here."}</p>}
          </div>
        )}
        {data?.truncated && <p class="faint xs pad">Showing the first 1000 folders. Use the filter to narrow it down.</p>}
      </div>

      {data && !atPlaces && (
        <div class="fb-foot">
          {data.canSelect && current ? (
            <>
              <div class="grow">
                <div class="bold truncate">{current.name}{data.isGit && <> <Badge tone="accent">git</Badge></>}</div>
                <div class="faint xs mono truncate" title={data.path}>{data.path}</div>
              </div>
              <Button primary disabled={busy} onClick={() => onChoose(data.path)}>{actionLabel}</Button>
            </>
          ) : <span class="faint small">Open a folder inside to select it. Home and root folders can't be added as a whole.</span>}
        </div>
      )}
    </div>
  );
}

function PlacesView({ places, onOpen }: { places: Place[]; onOpen: (p: string) => void }) {
  const groups: [string, Place[]][] = [
    ["Places", places.filter((p) => p.kind === "home" || p.kind === "root")],
    ["Quick access", places.filter((p) => p.kind === "folder")],
    ["Drives", places.filter((p) => p.kind === "drive")],
  ];
  return (
    <div class="stack loose">
      {groups.filter(([, l]) => l.length).map(([title, list]) => (
        <section class="section" key={title}>
          <h3 class="eyebrow">{title}</h3>
          <div class="list">
            {list.map((p) => (
              <button type="button" class={"item" + (p.available ? "" : " item-off")} key={p.path} disabled={!p.available} title={p.hint} onClick={() => onOpen(p.path)}>
                <span class="item-lead grow">
                  <Icon name={PLACE_ICON[p.kind]} size={16} />
                  <span class="item-main">
                    <span class="item-title">{p.name}{p.detail && p.kind === "drive" ? <span class="faint small"> · {p.detail}</span> : null}</span>
                    {p.available && p.detail && p.kind !== "drive" && <span class="item-sub mono truncate">{p.detail}</span>}
                  </span>
                </span>
                {p.available ? <Icon name="chevron-right" size={16} class="faint" /> : <Badge>Locked</Badge>}
              </button>
            ))}
          </div>
        </section>
      ))}
      {places.some((p) => p.kind === "drive" && !p.available) && (
        <Notice tone="accent">Folders outside your home are off-limits until you allow them on the device itself, in <code>policy.json</code> (<code>allowedRoots</code>). The dashboard can't change that.</Notice>
      )}
    </div>
  );
}
