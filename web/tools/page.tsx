import { api, rpc, useLoad } from "../api.ts";
import { usePageTitle } from "../prefs.ts";
import { href } from "../router.ts";
import { Header, Notice, Segmented } from "../ui.tsx";
import type { Device, Ws } from "./common.ts";
import { HowItWorks } from "./howitworks.tsx";
import { ToolsList } from "./toollist.tsx";

/**
 * Device → Agent tools (#/d/<id>/tools): the person's tools and skills, and how agents reach them.
 *   toollist.tsx   tools and skills, grouped as agents see them
 *   tooleditor.tsx add / edit one (kind, group, pinned, inputs, secrets)
 *   tooltest.tsx   run one from here
 *   howitworks.tsx the bridge and how its encrypted device channel works
 */
export function ToolsPage({ devId, tab }: { devId: string; tab: string }) {
  const dev = useLoad(async () => { const r = await api<Device[]>("/api/devices"); return r.ok ? r.data.find((d) => d.id === devId) ?? null : null; }, [devId]);
  const ws = useLoad(() => rpc<Ws[]>(devId, "ws.list"), [devId]);
  usePageTitle(dev.data?.name, "Agent tools");
  const current = tab === "connect" ? "connect" : "tools";
  const go = (t: string) => { location.hash = href(["d", devId, "tools"], { tab: t }); };
  const wsName = (id?: string) => (id ? ws.data?.find((w) => w.id === id)?.name ?? "removed workspace" : "All workspaces");
  return (
    <>
      <Header title="Agent tools" sub={dev.data?.name} showBack />
      <div class="page wide stack">
        {dev.data && !dev.data.online && <Notice tone="warn">The device is offline; tools load when it is back.</Notice>}
        {dev.data && dev.data.protocol < 17 && <Notice tone="warn">Update this device's daemon to use agent tools, questions, notifications and the calendar.</Notice>}
        <Segmented value={current} options={[["tools", "Tools & skills"], ["connect", "How it works"]]} onChange={go} label="Section" />
        {current === "tools" && <ToolsList devId={devId} ws={ws.data ?? []} wsName={wsName} />}
        {current === "connect" && <HowItWorks devId={devId} />}
      </div>
    </>
  );
}
