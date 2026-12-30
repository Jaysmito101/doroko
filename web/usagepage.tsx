import { UsageDetails } from "./agentusage.tsx";
import { byAccount, useAgentUsage } from "./agentusagekept.ts";
import { api, useLoad } from "./api.ts";
import type { Device } from "./devices.tsx";
import { usePageTitle } from "./prefs.ts";
import { href } from "./router.ts";
import { Button, Dot, Empty, ErrorBox, Header, Spinner } from "./ui.tsx";

/** Every coding agent's limits and account, on all devices at once. */
export function UsagePage() {
  usePageTitle("Usage");
  const devices = useLoad(async () => {
    const r = await api<Device[]>("/api/devices");
    if (!r.ok) throw new Error("failed to load devices");
    return r.data;
  }, [], 15_000, (e) => e.t === "online");
  const devs = devices.data ?? [], all = useAgentUsage(devs.map((d) => ({ id: d.id, online: d.online && (d.protocol ?? 1) >= 4 })));
  const groups = byAccount(devs.map((d) => ({ id: d.id, list: all.of(d.id).list }))), dev = (id: string) => devs.find((d) => d.id === id)!;
  const failed = devs.filter((d) => d.online && all.of(d.id).error), unread = devs.filter((d) => !all.of(d.id).list && !all.of(d.id).error);
  return <>
    <Header title="Usage"><Button sm icon="refresh" disabled={all.busy || !devs.some((d) => d.online)} onClick={() => void all.refresh()}>{all.busy ? "Checking…" : "Refresh all"}</Button></Header>
    <div class="page page-left">
      {devices.error && <ErrorBox msg={devices.error} retry={devices.reload} />}
      {failed.map((d) => <ErrorBox key={d.id} msg={`${d.name}: ${all.of(d.id).error}`} />)}
      {!groups.length && (devices.loading || all.busy ? <Spinner /> : <Empty icon="gauge" title="Nothing to show yet">Usage appears here once a device with a coding agent is online.</Empty>)}
      <div class="usage-accounts">
        {groups.map(({ usage, on }) => <section class="card" key={usage.id + on.map((o) => o.dev).join()} aria-label={usage.name}>
          <div class="usage-who"><h2>{usage.name}</h2>
            <span class="usage-devs">{on.map((o) => <a key={o.dev} href={href(["d", o.dev])}><Dot on={dev(o.dev).online} />{dev(o.dev).name}</a>)}</span></div>
          <UsageDetails usage={usage} loading={false} />
        </section>)}
      </div>
      {!!groups.length && unread.length > 0 && <p class="faint small">{all.busy ? "Still asking" : "Not heard from yet"}: {unread.map((d) => d.name).join(", ")}</p>}
      {!!groups.length && <p class="faint xs">Devices look again by themselves every few minutes while they are in use. A device that is offline shows what it last said.</p>}
    </div>
  </>;
}
