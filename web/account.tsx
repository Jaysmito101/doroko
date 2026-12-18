import { forgetDeviceKey, listRemembered } from "./devicekeys.ts";
import { disableNotifications, enableNotifications, notificationState, notificationsOn, pqE2eOn, setPqE2e, usePageTitle } from "./prefs.ts";
import { useEffect, useState } from "preact/hooks";
import { ago, api, toast, useLoad } from "./api.ts";
import { getTheme, setTheme, type Theme } from "./theme.ts";
import { Badge, Button, Card, Disclosure, ErrorBox, Field, Header, LinkButton, Section, Segmented, Spinner, type Tone } from "./ui.tsx";
import { href } from "./router.ts";
import { AdminUsers } from "./adminusers.tsx";

type Account = { username: string; totp: boolean; isAdmin: boolean; sessions: { id: string; createdAt: number; lastSeen: number; ip: string; ua: string; current: boolean }[] };

const shortUa = (ua: string) => {
  const b = /(Edg|Chrome|Firefox|Safari)\//.exec(ua)?.[1] ?? "Browser";
  const os = /(Windows|Android|iPhone|iPad|Mac OS X|Linux)/.exec(ua)?.[1] ?? "";
  return `${b === "Edg" ? "Edge" : b}${os ? " on " + os.replace("Mac OS X", "macOS") : ""}`;
};
const clean = (s: string) => s.replace(/\s/g, "");

const EVENTS: Record<string, [string, Tone]> = {
  login: ["Signed in", "ok"], login_failed: ["Failed sign-in attempt", "danger"], logout: ["Signed out", "neutral"],
  password_changed: ["Password changed", "warn"], totp_enabled: ["Two-factor enabled", "ok"], totp_disabled: ["Two-factor disabled", "danger"],
  password_setup_completed: ["Password setup completed", "ok"], user_created: ["User created", "neutral"], user_removed: ["User removed", "danger"], user_password_reset: ["Password reset link created", "warn"],
  recovery_code_used: ["Recovery code used", "warn"], session_revoked: ["Session signed out", "neutral"],
  enroll_token_created: ["Install command created", "neutral"], device_enrolled: ["Device enrolled", "ok"], device_reenrolled: ["Device re-installed", "ok"], agent_message_to_device: ["Agent message to another device", "neutral"], agent_shell_by_agent: ["Agent ran a command on a device", "warn"], device_renamed: ["Device renamed", "neutral"],
  device_removed: ["Device removed", "danger"], device_uninstalled: ["Device uninstalled", "danger"], device_action: ["Device action", "neutral"],
  update_signature_failed: ["Update signature rejected", "danger"], update_success: ["Daemon updated", "ok"],
  update_rollback: ["Daemon rolled back", "warn"], release_key_changed: ["Release keys updated", "warn"],
  share_created: ["Public link made", "warn"], share_revoked: ["Public link revoked", "neutral"],
};
type AuditRow = { id: number; ts: number; event: string; detail: string; ip: string };

/** Everything security-relevant that happened on this account. Look here if something seems off. */
function Activity() {
  const { data, error } = useLoad(async () => {
    const r = await api<AuditRow[]>("/api/account/audit");
    if (!r.ok) throw new Error("failed to load activity");
    return r.data;
  }, []);
  if (error) return <ErrorBox msg={error} />;
  if (!data) return <Spinner />;
  if (!data.length) return <p class="faint small">Nothing recorded yet.</p>;
  return (
    <div class="list">
      {data.map((e) => {
        const [label, tone] = EVENTS[e.event] ?? [e.event, "neutral" as Tone];
        return (
          <div class="item" key={e.id}>
            <div class="item-main">
              <div class="item-title cluster">{label}{tone !== "neutral" && tone !== "ok" && <Badge tone={tone}>Review</Badge>}</div>
              {e.detail && <div class="item-sub">{e.detail}</div>}
            </div>
            <div class="item-end" title={new Date(e.ts).toLocaleString()}>{ago(e.ts) === "just now" ? "just now" : `${ago(e.ts)} ago`}{e.ip ? ` · ${e.ip}` : ""}</div>
          </div>
        );
      })}
    </div>
  );
}

/** Entry point to the dedicated view for previews, patch source and per-asset view history. */
function SharedLinks() {
  const { data, error, reload } = useLoad(async () => {
    const r = await api<{ id: string; active: boolean }[]>("/api/shares");
    if (!r.ok) throw new Error("failed to load shared links");
    return r.data;
  }, []);
  const active = (data ?? []).filter((s) => s.active);
  return (
    <div id="shares">
      <Section title="Shared assets">
        {error ? <ErrorBox msg={error} retry={reload} /> : !data ? <Spinner /> : !data.length
          ? <div class="stack"><p class="faint small">Nothing is shared. Linked images and report trackers will appear here.</p><LinkButton block href={href(["shares"])}>Open shared assets</LinkButton></div>
          : <div class="stack"><p class="faint small">{data.length} asset{data.length === 1 ? "" : "s"} · {active.length} active public link{active.length === 1 ? "" : "s"}</p><LinkButton block href={href(["shares"])}>View shared assets</LinkButton></div>}
      </Section>
    </div>
  );
}

function Appearance() {
  const [theme, setT] = useState<Theme>(getTheme());
  return (
    <Section title="Appearance">
      <Card>
        <div class="row">
          <div><div class="card-title">Theme</div><div class="faint small">Follows your device unless set here.</div></div>
          <Segmented label="Theme" value={theme} onChange={(t) => { setTheme(t); setT(t); }}
            options={[["system", "Auto"], ["light", "Light"], ["dark", "Dark"]]} />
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
        <div class="faint small">The first time this browser opens an encrypted session (shell, browser) with a device, you compare that device's key fingerprint with <code>doroko fingerprint</code> on it. This browser then remembers the key and refuses a different one, so a server cannot pose as the device. Forget a key only after you reinstalled or reset the device and checked its new fingerprint.</div>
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
  const [on, setOn] = useState(pqE2eOn());
  const toggle = async () => {
    const next = !on;
    setPqE2e(next);
    setOn(next);
    if (next) {
      try { await api("/api/chats/cache", "DELETE"); } catch {}
      toast("Post-quantum E2E encryption enabled");
    } else {
      toast("Encrypted dashboard turned off");
    }
  };
  return (
    <Section title="Encrypted dashboard" action={<Badge tone={on ? "ok" : "neutral"}>{on ? "ML-KEM-768 + X25519" : "Off"}</Badge>}>
      <Card>
        <div class="row">
          <div>
            <div class="card-title">Post-quantum end-to-end encryption</div>
            <div class="faint small">
              Encrypts all WebSocket frames and device RPCs (chats, files, and replies) end-to-end between this browser and each device using hybrid ML-KEM-768 + X25519 + AES-256-GCM so the relay server cannot read conversation contents. Remote shell sessions always use a separate, device-authenticated post-quantum E2E channel over a direct WebRTC DataChannel.
            </div>
          </div>
          <Button sm aria-pressed={on} class={on ? "btn-on" : ""} onClick={() => void toggle()}>{on ? "On" : "Off"}</Button>
        </div>
      </Card>
    </Section>
  );
}

/** How many chats the server remembers for while a device is away (server/chatcache.ts). */
function ChatMemory() {
  const { data, error, reload } = useLoad(async () => { const r = await api<{ keep: number; max: number; items: unknown[] }>("/api/chats/cache"); if (!r.ok) throw new Error("failed to load"); return r.data; }, []);
  const [v, setV] = useState<string | null>(null);
  const shown = v ?? String(data?.keep ?? "");
  const save = async () => {
    const r = await api<{ error?: string }>("/api/chats/cache", "PATCH", { keep: Number(shown) });
    if (!r.ok) { toast(r.data?.error ?? "Could not save", true); return; }
    toast("Saved"); setV(null); reload();
  };
  const clear = async () => { if (!confirm("Forget the saved chat list? It fills again as your devices answer.")) return; await api("/api/chats/cache", "DELETE"); toast("Cleared"); reload(); };
  return (
    <Section title="Chats">
      <Card>
        {error ? <ErrorBox msg={error} retry={reload} /> : !data ? <Spinner /> : <div class="stack">
          <Field label="Chats the server remembers" id="chat-keep" hint={`Titles and a short preview of the newest chats, shown while a device is offline. 0 turns it off; up to ${data.max}. Messages are never stored.`}>
            <input id="chat-keep" inputMode="numeric" value={shown} onInput={(e) => setV(e.currentTarget.value.replace(/\D/g, ""))} />
          </Field>
          <div class="row wrap"><Button sm primary disabled={v === null || shown === "" || Number(shown) > data.max} onClick={() => void save()}>Save</Button><Button sm ghost danger icon="trash" onClick={() => void clear()}>Forget saved list ({data.items.length})</Button></div>
        </div>}
      </Card>
    </Section>
  );
}

function Notifications() {
  const [state, setState] = useState(notificationState());
  const [on, setOn] = useState(notificationsOn());
  const toggle = async () => {
    if (on) { disableNotifications(); setOn(false); return; }
    const ok = await enableNotifications();
    setState(notificationState()); setOn(ok);
    if (!ok) toast(notificationState() === "denied" ? "Notifications are blocked for this site in your browser settings." : "Notifications were not enabled.", true);
  };
  return (
    <Section title="Notifications">
      <Card>
        <div class="row">
          <div>
            <div class="card-title">Agent replies</div>
            <div class="faint small">
              {state === "unsupported" ? "This browser cannot show notifications."
                : "Notify this browser when an agent finishes while Doroko is in the background. It works while Doroko is open in a tab or window, not when the browser is closed, and some phone browsers only allow it for an installed web app. The notification never shows what was said."}
            </div>
          </div>
          <Button sm disabled={state === "unsupported"} aria-pressed={on} class={on ? "btn-on" : ""} onClick={toggle}>{on ? "On" : "Off"}</Button>
        </div>
      </Card>
    </Section>
  );
}

function Password() {
  const [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement, f = new FormData(form);
    if (f.get("next") !== f.get("again")) return toast("New passwords do not match", true);
    setBusy(true);
    const r = await api("/api/account/password", "POST", { current: f.get("current"), next: f.get("next") });
    setBusy(false);
    if (r.ok) { toast("Password changed. Other sessions signed out."); form.reset(); } else toast(r.data?.error ?? "Failed", true);
  };
  return (
    <Section title="Password">
      <Card>
        <form class="stack" onSubmit={submit}>
          <Field label="Current password" id="cp"><input id="cp" name="current" type="password" autocomplete="current-password" required /></Field>
          <Field label="New password" id="np" hint="At least 12 characters."><input id="np" name="next" type="password" autocomplete="new-password" minLength={12} maxLength={256} required /></Field>
          <Field label="Repeat new password" id="np2"><input id="np2" name="again" type="password" autocomplete="new-password" minLength={12} required /></Field>
          <Button primary block type="submit" disabled={busy}>Update password</Button>
        </form>
      </Card>
    </Section>
  );
}

function Totp({ enabled, onChange }: { enabled: boolean; onChange: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [pw, setPw] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const start = async () => {
    const r = await api("/api/account/totp/setup", "POST");
    if (r.ok) setSetup(r.data); else toast(r.data?.error ?? "Failed", true);
  };
  const enable = async () => {
    const r = await api("/api/account/totp/enable", "POST", { code: clean(code) });
    if (r.ok) { toast("Two-factor enabled"); setSetup(null); setCode(""); setCodes(r.data.recoveryCodes); onChange(); } else toast(r.data?.error ?? "Failed", true);
  };
  const disable = async () => {
    const r = await api("/api/account/totp/disable", "POST", { password: pw, code: clean(code) });
    if (r.ok) { toast("Two-factor disabled"); setCode(""); setPw(""); onChange(); } else toast(r.data?.error ?? "Failed", true);
  };
  return (
    <Section title="Two-factor authentication" action={<Badge tone={enabled ? "ok" : "neutral"}>{enabled ? "On" : "Off"}</Badge>}>
      <Card>
        <div class="stack">
          {!enabled && !setup && <>
            <p class="muted small">Protect sign-in with an authenticator app (TOTP). You'll get recovery codes in case you lose it.</p>
            <div><Button primary onClick={start}>Set up two-factor</Button></div>
          </>}
          {!enabled && setup && <>
            <p class="small">Add this account in your authenticator app, then enter the 6-digit code.</p>
            <LinkButton block href={setup.uri}>Open in authenticator app</LinkButton>
            <Field label="Or enter this key manually"><pre class="codeblock">{setup.secret}</pre></Field>
            <Field label="Code" id="tc"><input id="tc" inputMode="numeric" autocomplete="one-time-code" maxLength={7} value={code} onInput={(e) => setCode((e.target as HTMLInputElement).value)} /></Field>
            <Button primary block disabled={clean(code).length !== 6} onClick={enable}>Verify and enable</Button>
          </>}
          {codes && <>
            <p class="small"><span class="bold">Save these recovery codes now.</span> Each works once if you lose your authenticator. They won't be shown again.</p>
            <pre class="codeblock">{codes.join("\n")}</pre>
            <Button primary block onClick={() => setCodes(null)}>I saved them</Button>
          </>}
          {enabled && !codes && <>
            <Field label="Password" id="dp"><input id="dp" type="password" value={pw} autocomplete="current-password" onInput={(e) => setPw((e.target as HTMLInputElement).value)} /></Field>
            <Field label="Current code" id="dc"><input id="dc" inputMode="numeric" maxLength={7} value={code} onInput={(e) => setCode((e.target as HTMLInputElement).value)} /></Field>
            <Button danger block disabled={!pw || clean(code).length !== 6} onClick={disable}>Disable two-factor</Button>
          </>}
        </div>
      </Card>
    </Section>
  );
}

export function AccountPage({ onLogout }: { onLogout: () => void }) {
  usePageTitle("Account");
  const { data, error, loading, reload } = useLoad(async () => {
    const r = await api<Account>("/api/account");
    if (!r.ok) throw new Error("failed to load account");
    return r.data;
  }, []);
  const revoke = async (id: string) => { await api("/api/account/sessions/revoke", "POST", { id }); toast("Session signed out"); reload(); };
  const logout = async () => { await api("/api/logout", "POST"); onLogout(); };
  useEffect(() => { if (data && /[?&]v=shares/.test(location.hash)) document.getElementById("shares")?.scrollIntoView({ block: "start" }); }, [!!data]);
  return (
    <>
      <Header title="Account" sub={data?.username} />
      <div class="page page-left page-form">
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data && <Spinner />}
        {data && <>
          <Appearance />
          <EncryptedDashboard />
          <DeviceKeys />
          <ChatMemory />
          <Notifications />
          <Password />
          <Totp enabled={data.totp} onChange={reload} />
          <SharedLinks />
          {data.isAdmin && <AdminUsers />}
          <Section title="Active sessions" action={data.sessions.length > 1 && <Button sm danger onClick={() => revoke("others")}>Sign out others</Button>}>
            <div class="list">
              {data.sessions.map((s) => (
                <div class="item" key={s.id}>
                  <div class="item-main">
                    <div class="item-title">{shortUa(s.ua)} {s.current && <Badge tone="ok">This device</Badge>}</div>
                    <div class="item-sub">{s.ip || "unknown ip"} · active {ago(s.lastSeen)}</div>
                  </div>
                  {!s.current && <Button sm danger onClick={() => revoke(s.id)}>Sign out</Button>}
                </div>
              ))}
            </div>
          </Section>
          <Section title="Security">
            <Disclosure icon="shield" title="Security activity" meta={<span class="small">last 100 events</span>}><Activity /></Disclosure>
          </Section>
          <Button block icon="logout" onClick={logout}>Sign out</Button>
        </>}
      </div>
    </>
  );
}
