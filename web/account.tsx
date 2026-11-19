import { disableNotifications, enableNotifications, notificationState, notificationsOn, usePageTitle } from "./prefs.ts";
import { useEffect, useState } from "preact/hooks";
import { ago, api, toast, useLoad } from "./api.ts";
import { getTheme, setTheme, type Theme } from "./theme.ts";
import { Badge, Button, Card, Disclosure, ErrorBox, Field, Header, LinkButton, Section, Segmented, Spinner, type Tone } from "./ui.tsx";

type Account = { username: string; totp: boolean; sessions: { id: string; createdAt: number; lastSeen: number; ip: string; ua: string; current: boolean }[] };

const shortUa = (ua: string) => {
  const b = /(Edg|Chrome|Firefox|Safari)\//.exec(ua)?.[1] ?? "Browser";
  const os = /(Windows|Android|iPhone|iPad|Mac OS X|Linux)/.exec(ua)?.[1] ?? "";
  return `${b === "Edg" ? "Edge" : b}${os ? " on " + os.replace("Mac OS X", "macOS") : ""}`;
};
const clean = (s: string) => s.replace(/\s/g, "");

const EVENTS: Record<string, [string, Tone]> = {
  login: ["Signed in", "ok"], login_failed: ["Failed sign-in attempt", "danger"], logout: ["Signed out", "neutral"],
  password_changed: ["Password changed", "warn"], totp_enabled: ["Two-factor enabled", "ok"], totp_disabled: ["Two-factor disabled", "danger"],
  recovery_code_used: ["Recovery code used", "warn"], session_revoked: ["Session signed out", "neutral"],
  enroll_token_created: ["Install command created", "neutral"], device_enrolled: ["Device enrolled", "ok"], device_renamed: ["Device renamed", "neutral"],
  device_removed: ["Device removed", "danger"], device_uninstalled: ["Device uninstalled", "danger"], device_action: ["Device action", "neutral"],
  share_created: ["Public image link made", "warn"], share_revoked: ["Public link revoked", "neutral"],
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

type ShareView = { ts: number; ip: string; ua: string; referer: string };
type Share = { id: string; url: string; label: string; name: string; size: number; createdAt: number; expiresAt: number; revoked: boolean; active: boolean; views: number; lastView: number; log: ShareView[] };
const host = (u: string) => { try { return new URL(u).host; } catch { return u; } };

/** Every view of one shared link: when, from which address, with what, and from which page. */
function ShareLog({ id }: { id: string }) {
  const { data, error } = useLoad(async () => {
    const r = await api<Share>(`/api/shares/${id}`);
    if (!r.ok) throw new Error("failed to load the views");
    return r.data;
  }, [id]);
  if (error) return <ErrorBox msg={error} />;
  if (!data) return <Spinner />;
  if (!data.log.length) return <p class="faint small">Nobody has opened this link yet.</p>;
  return (
    <div class="list share-log">
      {data.log.map((v, i) => (
        <div class="item" key={i}>
          <div class="item-main">
            <div class="item-title mono small">{v.ip || "unknown address"}</div>
            <div class="item-sub">{shortUa(v.ua)}{v.referer ? ` · from ${host(v.referer)}` : ""}</div>
          </div>
          <div class="item-end" title={new Date(v.ts).toLocaleString()}>{ago(v.ts) === "just now" ? "just now" : `${ago(v.ts)} ago`}</div>
        </div>
      ))}
    </div>
  );
}

/** Public links to images you shared from patch reports: who opened them, and a way to turn them off. */
function SharedLinks() {
  const { data, error, reload } = useLoad(async () => {
    const r = await api<Share[]>("/api/shares");
    if (!r.ok) throw new Error("failed to load shared links");
    return r.data;
  }, []);
  const revoke = async (id: string) => {
    if (!confirm(id === "all" ? "Revoke every shared link? The images stop loading wherever they were pasted." : "Revoke this link? The image stops loading wherever it was pasted.")) return;
    const r = await api("/api/shares/revoke", "POST", { id });
    if (r.ok) { toast(id === "all" ? "All shared links revoked" : "Link revoked"); reload(); } else toast("Could not revoke", true);
  };
  const copy = async (url: string) => { try { await navigator.clipboard.writeText(url); toast("Link copied"); } catch { toast("Could not copy", true); } };
  const active = (data ?? []).filter((s) => s.active);
  return (
    <div id="shares">
      <Section title="Shared links" action={active.length > 1 && <Button sm danger onClick={() => revoke("all")}>Revoke all</Button>}>
        {error ? <ErrorBox msg={error} retry={reload} /> : !data ? <Spinner /> : !data.length
          ? <p class="faint small">Nothing is shared. When you export a patch report with linked images, each image gets a public link here; everything else in Doroko stays private.</p>
          : <div class="list">
            {data.map((s) => (
              <div class="item share-item" key={s.id}>
                <div class="item-main">
                  <div class="item-title cluster"><span class="truncate">{s.name}</span>{s.revoked ? <Badge>Revoked</Badge> : !s.active ? <Badge>Expired</Badge> : <Badge tone="warn">Public</Badge>}</div>
                  <div class="item-sub">{s.label} · {s.views} view{s.views === 1 ? "" : "s"}{s.lastView ? `, last ${ago(s.lastView) === "just now" ? "just now" : `${ago(s.lastView)} ago`}` : ""} · {s.active ? `expires ${new Date(s.expiresAt).toLocaleDateString()}` : `made ${new Date(s.createdAt).toLocaleDateString()}`}</div>
                  {s.views > 0 && <Disclosure flat title="Who opened it" meta={<span class="small">{s.views}</span>}><ShareLog id={s.id} /></Disclosure>}
                </div>
                {s.active && <div class="share-actions">
                  <Button sm onClick={() => copy(s.url)}>Copy</Button>
                  <Button sm danger onClick={() => revoke(s.id)}>Revoke</Button>
                </div>}
              </div>
            ))}
          </div>}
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
          <Notifications />
          <Password />
          <Totp enabled={data.totp} onChange={reload} />
          <SharedLinks />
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
          <p class="faint small">New users are created on the server with <code>bun run cli user add</code>.</p>
          <Button block icon="logout" onClick={logout}>Sign out</Button>
        </>}
      </div>
    </>
  );
}
