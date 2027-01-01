import { STATIC, UMAMI } from "./build.ts";
import { COUNTED } from "./usage.ts";
import { restoreAccount } from "./api.ts";
import { forgetDeviceKey, listRemembered } from "./devicekeys.ts";
import { AlertSettingsForm } from "./inbox.tsx";
import { usePageTitle } from "./prefs.ts";
import { useEffect, useState } from "preact/hooks";
import { ACTIVITY, type ActivityRow } from "../shared/activity.ts";
import { ago, api, rpc, toast, useLoad } from "./api.ts";
import { getEffects, setEffects, getTheme, setTheme, type Theme } from "./theme.ts";
import { Badge, Button, Card, Disclosure, ErrorBox, Header, Section, Segmented, Spinner } from "./ui.tsx";
import { AccountKeySection } from "./accountkeyui.tsx";
import type { ApprovalRequest } from "./accountkey.ts";
import { FindDevices } from "./meetui.tsx";
import { TurnRelays } from "./turnui.tsx";
import { Backups } from "./backupui.tsx";
import { startTour } from "./tour.ts";
import { MentorSettings } from "./chat/mentor.tsx";

type Account = { accountId: string };

const clean = (s: string) => s.replace(/\s/g, "");

type Line = ActivityRow & { id: string; device: string };
/** What each device recorded about its own security, newest first. The devices keep it; the ones that are off cannot be asked. */
function Activity() {
  const [all, setAll] = useState(false);
  const { data, error } = useLoad(async () => {
    const r = await api<{ id: string; name: string; online: boolean }[]>("/api/devices");
    if (!r.ok) throw new Error("failed to load your devices");
    const lines: Line[] = [], missing: string[] = [];
    await Promise.all(r.data.map(async (d) => {
      if (!d.online) return void missing.push(d.name);
      try { for (const [i, row] of (await rpc<ActivityRow[]>(d.id, "activity.list", { limit: 100 })).entries()) lines.push({ ...row, id: `${d.id}:${row.ts}:${i}`, device: d.name }); }
      catch { missing.push(d.name); }
    }));
    return { lines: lines.sort((a, b) => b.ts - a.ts), missing: missing.sort() };
  }, []);
  if (error) return <ErrorBox msg={error} />;
  if (!data) return <Spinner />;
  const shown = all ? data.lines : data.lines.slice(0, 30);
  return (
    <div class="stack">
      {data.missing.length > 0 && <p class="faint small">Not reachable now, so not included: {data.missing.join(", ")}.</p>}
      {!data.lines.length && <p class="faint small">Nothing recorded yet.</p>}
      {shown.length > 0 && <div class="list">
        {shown.map((e) => {
          const [label, tone] = ACTIVITY[e.event] ?? [e.event, ""];
          return (
            <div class="item" key={e.id}>
              <div class="item-main">
                <div class="item-title cluster">{label}{tone === "warn" && <Badge tone="warn">Review</Badge>}</div>
                <div class="item-sub">{e.device}{e.detail ? ` · ${e.detail}` : ""}</div>
              </div>
              <div class="item-end" title={new Date(e.ts).toLocaleString()}>{ago(e.ts) === "just now" ? "just now" : `${ago(e.ts)} ago`}</div>
            </div>
          );
        })}
      </div>}
      {data.lines.length > shown.length && <Button sm ghost onClick={() => setAll(true)}>Show all {data.lines.length}</Button>}
    </div>
  );
}

function Appearance() {
  const [theme, setT] = useState<Theme>(getTheme());
  const [effects, setE] = useState(getEffects());
  return (
    <Section title="Appearance">
      <Card>
        <div class="row">
          <div><div class="card-title">Theme</div><div class="faint small">Follows your device unless set here.</div></div>
          <Segmented label="Theme" value={theme} onChange={(t) => { setTheme(t); setT(t); }}
            options={[["system", "Auto"], ["light", "Light"], ["dark", "Dark"]]} />
        </div>
        <div class="row">
          <div><div class="card-title">Animations</div><div class="faint small">Effects in chats, and movement when pages, menus and dialogs open. In this browser only; always off when your device asks for less motion.</div></div>
          <Segmented label="Animations" value={effects ? "on" : "off"} onChange={(v) => { setEffects(v === "on"); setE(v === "on"); }} options={[["on", "On"], ["off", "Off"]]} />
        </div>
      </Card>
    </Section>
  );
}

/** The device keys this browser remembers (web/devicekeys.ts): what lets it tell a device from a server pretending to be one. */
function DeviceKeys() {
  const [keys, setKeys] = useState<{ id: string; name: string; fingerprint: string; at: number }[] | null>(null);
  const reload = () => void listRemembered().then(setKeys);
  useEffect(reload, []);
  return (
    <Section title="Device keys">
      <Card>
        <div class="faint small">The first time this browser opens an encrypted device RPC, shell, or browser session, compare the device's key fingerprint with <code>doroko fingerprint</code> on it. This browser then remembers the key and refuses a different one, so a server cannot pose as the device. Forget a key only after you reinstalled or reset the device and checked its new fingerprint.</div>
        {keys && keys.length === 0 && <p class="faint small">No device keys are remembered yet.</p>}
        {keys && keys.length > 0 && <div class="list">{keys.map((k) => (
          <div class="item" key={k.id}>
            <span class="item-main"><span class="item-title">{k.name}</span><span class="item-sub mono">{k.fingerprint}</span></span>
            <Button sm ghost danger onClick={() => { if (confirm(`Forget the remembered key of "${k.name}"? The next session asks you to check its fingerprint again.`)) { forgetDeviceKey(k.id); reload(); toast("Key forgotten"); } }}>Forget</Button>
          </div>
        ))}</div>}
      </Card>
    </Section>
  );
}

function EncryptedDashboard() {
  return (
    <Section title="Encrypted dashboard" action={<Badge tone="ok">Required</Badge>}>
      <Card>
        <div class="row">
          <div>
            <div class="card-title">Post-quantum end-to-end encryption</div>
            <div class="faint small">
              The dashboard WebSocket requires a post-quantum encrypted session. Device RPCs use a second, device-authenticated ML-KEM-768 + X25519 + AES-256-GCM layer, so the server only forwards their ciphertext and routing details. Account APIs are handled by the server. Remote shell sessions use a separate authenticated E2E channel, over a WebRTC DataChannel of their own where there is a path for one.
            </div>
          </div>
        </div>
      </Card>
    </Section>
  );
}

/** The static version counts by itself (web/usage.ts). */
const VisitStatistics = () => (
  <Section title="Usage statistics">
    <Card>
      <div class="faint small">{COUNTED ? <>Whoever runs this site counts which pages and features are used, together with the browser, screen size, language and an approximate location. They are kept at <b>{new URL(UMAMI!.url).host}</b>, which sees your IP address. Your account and devices, names, messages, files and code are never part of it. To opt out, turn on <b>Do Not Track</b> or <b>Global Privacy Control</b> in your browser.</>
        : "Whoever runs this site counts how it is used. Your browser asks not to be tracked, so nothing is counted here."}</div>
    </Card>
  </Section>
);

/** Shown only where the server keeps statistics: what it counts about this account, said plainly. */
function UsageStatistics() {
  const { data } = useLoad(async () => (await api<{ on: boolean; host?: string; as?: string }>("/api/usage")).data, []);
  if (!data?.on) return null;
  return (
    <Section title="Usage statistics">
      <Card>
        <div class="faint small">Whoever runs this server counts which pages and features each account uses, together with the browser, screen size, language, an approximate location and your devices' system and version. They are kept at <b>{data.host}</b> under the start of your account ID, <code>{data.as}</code>. Names, messages, files and code are never part of it.</div>
      </Card>
    </Section>
  );
}

const Notifications = () => <Section title="Notifications"><Card><AlertSettingsForm /></Card></Section>;

export function AccountPage({ onLogout, browserRequests }: { onLogout: () => void; browserRequests: ApprovalRequest[] }) {
  usePageTitle("Account");
  const { data, error, loading, reload } = useLoad(async () => {
    const r = await api<Account>("/api/account").catch(async (e) => { // the server is away: the page is about what this browser has
      if ((e as Error).name !== "ServerAway") throw e;
      return { ok: true, data: { accountId: await restoreAccount() } as Account };
    });
    if (!r.ok) throw new Error("failed to load account");
    return r.data;
  }, []);
  return (
    <>
      <Header title="Account" sub={data?.accountId}><Button sm icon="info" onClick={() => void startTour()}>Show me around</Button></Header>
      <div class="page page-left page-form">
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data && <Spinner />}
        {data && <>
          <AccountKeySection requests={browserRequests} />
          <Appearance />
          <MentorSettings />
          {!STATIC && <EncryptedDashboard />}
          <FindDevices />
          <TurnRelays />
          <DeviceKeys />
          <Backups />
          <Notifications />
          {!STATIC && <UsageStatistics />}
          {UMAMI && <VisitStatistics />}
          <Section title="Security">
            <Disclosure icon="shield" title="Security activity" meta={<span class="small">kept by each device</span>}><Activity /></Disclosure>
          </Section>
          <Button block icon="logout" onClick={onLogout}>Sign out and forget this browser</Button>
        </>}
      </div>
    </>
  );
}
