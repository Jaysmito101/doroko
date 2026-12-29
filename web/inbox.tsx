import { BASE } from "./build.ts";
import { useEffect, useState } from "preact/hooks";
import { createPortal } from "preact/compat";
import { alertTag, alertText, needsYou, noticeHref, parseQuiet, threadOf, type AlertRule } from "../shared/alerts.ts";
import { parseNotice, type InboxItem } from "../shared/bridge.ts";
import { openNotice } from "./accountkey.ts";
import { disablePush, enablePush, keepPush, pushOn, pushSupported, setAlerts, useAlerts, pushIdHere } from "./alerts.ts";
import { ago, api, rpc, toast } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";
import { RefAvatar } from "./persona.tsx";
import { disableNotifications, enableNotifications, notificationHelp, notificationsOn, showBrowserNotification } from "./prefs.ts";
import { Button, Empty, ErrorBox, IconButton, Segmented, Sheet, Spinner } from "./ui.tsx";

/**
 * Notifications: what your agents want from you ("Needs you") and what happened ("Updates"), from every device.
 * One small store keeps the nav badge, the list and the live toasts in step.
 */
let items: InboxItem[] | null = null, unread = 0, error = "";
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

type Row = { id: number; sealed: string; read: boolean };
let sources: string[] = [];
let generation = 0;
let loading = false, again = false;
const decoded = new Map<string, InboxItem>();

async function reveal(row: Row, names: Map<string, string>): Promise<InboxItem | null> {
  const known = decoded.get(row.sealed);
  if (known?.id === row.id) return { ...known, read: row.read };
  const raw = await openNotice(row.sealed);
  if (!raw || raw.id !== row.id || typeof raw.dev !== "string" || typeof raw.ts !== "number") return null;
  const notice = parseNotice(raw);
  if (!notice || notice.sealed) return null;
  return { ...notice, thread: notice.thread ?? "", id: row.id, dev: raw.dev,
    device: names.get(raw.dev) ?? raw.dev, ts: raw.ts, read: row.read };
}

export async function loadInbox() {
  if (loading) { again = true; return; }
  loading = true;
  const epoch = generation;
  try {
    const devices = await api<{ id: string; name: string; online: boolean }[]>("/api/devices");
    if (epoch !== generation) return;
    if (devices.ok) sources = devices.data.filter(d => d.online).map(d => d.id);
    const names = new Map(devices.ok ? devices.data.map(d => [d.id, d.name] as const) : []);
    const lists = await Promise.all(sources.map(dev => rpc<Row[]>(dev, "inbox.list").catch(() => null)));
    if (!lists.some(Boolean)) throw new Error("Connect an authorized device to view your inbox.");
    const rows = new Map<number, Row>();
    for (const list of lists) for (const row of list ?? []) {
      if (!rows.get(row.id)?.read) rows.set(row.id, row);
    }
    const sorted = [...rows.values()].sort((a,b) => b.id - a.id).slice(0, 100);
    const result = await Promise.all(sorted.map(row => reveal(row, names)));
    if (epoch !== generation) return;
    const previous = items && new Set(items.map(i => i.id)), open = new Set(items?.filter((i) => i.ask && !i.read).map((i) => i.id));
    decoded.clear();
    items = [];
    result.forEach((item, index) => {
      if (!item) return;
      decoded.set(sorted[index]!.sealed, item);
      items!.push(item);
      if (previous && !previous.has(item.id) && !item.read && !seenHere(item)) show(item);
      if (item.read && open.has(item.id)) closeAlert(item); // answered, here or on another device
    });
    unread = items.filter(i => !i.read).length;
    error = items.length < sorted.length ? "Some notices could not be opened. Check your inbox key in Account." : "";
    emit();
  } catch (e) {
    if (epoch === generation) { error = String(e); emit(); }
  } finally {
    loading = false;
    if (again) { again = false; void loadInbox(); }
  }
}
async function markRead(ids: number[], clear = false) {
  if (!ids.length) return;
  const epoch = generation;
  if (items) { for (const i of items) if (ids.includes(i.id)) i.read = true; if (clear) items = items.filter((i) => !ids.includes(i.id)); }
  unread = items?.filter(i => !i.read).length ?? 0;
  emit();
  const updated = await Promise.all(sources.map(dev => rpc(dev, "inbox.update", { ids: ids.slice(0, 100), clear }).catch(() => false)));
  if (epoch !== generation) return;
  if (!updated.some(Boolean)) { error = "Could not update the inbox."; emit(); }
  else await loadInbox();
}
/** The conversations open in a visible tab (a chat and its side threads): what arrives there is seen as it arrives. */
const viewing = new Map<object, { dev: string; thread: string }>();
const inView = (i: InboxItem) => [...viewing.values()].some((v) => i.dev === v.dev && v.thread === threadOf(i));
const seenHere = (i: InboxItem) => !document.hidden && inView(i);

/** You have this conversation open, so you have seen what its notifications announce. A question stays until it is answered. */
function markThreadSeen(dev: string, thread: string) {
  const ids = (items ?? []).filter((i) => !i.read && !i.ask && i.dev === dev && threadOf(i) === thread).map((i) => i.id);
  if (ids.length) void markRead(ids);
}

/** While a conversation is open: mark its notices read now, again whenever the tab comes back into view, and as new ones arrive. */
export function useSeenThread(dev: string, thread: string) {
  useEffect(() => {
    if (!thread) return;
    const me = {};
    viewing.set(me, { dev, thread });
    const look = () => { if (!document.hidden) markThreadSeen(dev, thread); };
    look();
    subs.add(look); // the inbox (re)loaded: this conversation's items may be in it now
    document.addEventListener("visibilitychange", look);
    return () => { viewing.delete(me); subs.delete(look); document.removeEventListener("visibilitychange", look); };
  }, [dev, thread]);
}

function useInbox() {
  const [, set] = useState(0);
  useEffect(() => { const f = () => set((n) => n + 1); subs.add(f); return () => { subs.delete(f); }; }, []);
  return { items, unread, error };
}

/** The unread count, for a badge or a tab. */
export const useInboxCount = () => useInbox().unread;

/** Mounted once in the app shell: loads the count, and turns live notices into a toast (and a browser notification when you are elsewhere). */
export function useInboxFeed() {
  useEffect(() => {
    const refresh = () => void loadInbox();
    refresh();
    window.addEventListener("doroko:inbox", refresh);
    window.addEventListener("online", refresh);
    const timer = setInterval(refresh, 60_000);
    // a browser notification was clicked while this tab was open
    const go = (e: MessageEvent) => { if (e.data?.t === "go" && typeof e.data.hash === "string" && e.data.hash.startsWith("#/")) location.hash = e.data.hash; };
    navigator.serviceWorker?.addEventListener("message", go);
    const keep = setTimeout(() => void keepPush().catch(() => {}), 15_000);
    return () => {
      generation++;
      items = null; unread = 0; error = ""; sources = []; decoded.clear();
      clearInterval(timer); clearTimeout(keep);
      navigator.serviceWorker?.removeEventListener("message", go);
      window.removeEventListener("doroko:inbox", refresh);
      window.removeEventListener("online", refresh);
    };
  }, []);
  return useInbox().unread;
}

/** A live notice (already opened): into the list, a toast, and a browser notification when the tab is in the background. */
function show(i: InboxItem) {
  if (i.silent) return;
  const { title, body } = alertText(i);
  if (!document.hidden) toast(body ? `${title}: ${body.split("\n")[0]!.slice(0, 90)}` : title, i.level === "error");
  else if (notificationsOn() && !pushOn()) void showBrowserNotification(title, body, alertTag(i), noticeHref(i)); // a subscribed browser hears it from the device itself
}
/** Its alert goes away with the question. */
function closeAlert(i: InboxItem) {
  void navigator.serviceWorker?.getRegistration(BASE).then((r) => r?.getNotifications({ tag: alertTag(i) })).then((all) => all?.forEach((n) => n.close())).catch(() => {});
}

// ---------------- the list ----------------
export type Group = { key: string; items: InboxItem[]; unread: number };
/** One row per conversation, newest first; every open question has its own. */
export function groupNotices(list: InboxItem[]): { needs: Group[]; updates: Group[] } {
  const needs = new Map<string, Group>(), updates = new Map<string, Group>();
  for (const i of list) {
    const mine = !i.read && needsYou(i), into = mine ? needs : updates;
    const key = mine && i.ask ? `ask:${i.ask}` : i.thread ? `${i.dev}:${i.thread}` : `${i.dev}:${i.ws}:${i.page ?? ""}`;
    const g = into.get(key) ?? { key, items: [], unread: 0 };
    g.items.push(i); if (!i.read) g.unread++;
    into.set(key, g);
  }
  return { needs: [...needs.values()], updates: [...updates.values()] };
}
/** Who it is from: "Tom", "Tom and Aqua", "Tom and 3 others". */
export function namesOf(list: InboxItem[]): string {
  const names = [...new Set(list.map((i) => i.who?.name).filter((x): x is string => !!x))];
  return names.length > 2 ? `${names[0]} and ${names.length - 1} others` : names.join(" and ");
}
const ICON: Record<InboxItem["kind"], IconName> = { ask: "message", notify: "info", schedule: "calendar", reply: "message" };

function Faces({ list }: { list: InboxItem[] }) {
  const seen = new Map(list.filter((i) => i.who).map((i) => [i.who!.id + (i.who!.agent ?? ""), i])), first = list[0]!;
  if (!seen.size) return <span class="note-faces"><span class="note-ico"><Icon name={ICON[first.kind]} size={16} /></span></span>;
  return <span class={"note-faces" + (seen.size > 1 ? " many" : "")}>{[...seen.values()].slice(0, 2).map((i) => <RefAvatar key={i.id} dev={i.dev} p={i.who!} size={seen.size > 1 ? 20 : 28} />)}</span>;
}

/** Answers a question where it stands, with the same request as its card in the conversation. */
function QuickAnswer({ i }: { i: InboxItem }) {
  const [busy, setBusy] = useState(""), [text, setText] = useState("");
  const send = async (answer: string) => {
    if (busy || !answer.trim()) return;
    setBusy(answer);
    try { await rpc(i.dev, "chat.answer", { thread: threadOf(i), ask: i.ask, answer: answer.trim() }); toast("Answered"); await markRead([i.id]); }
    catch (e) { toast((e as Error).message, true); setBusy(""); void loadInbox(); }
  };
  return <div class="note-answer">
    {i.options?.map((o, n) => <Button sm key={o} primary={n === 0} disabled={!!busy} onClick={() => void send(o)}>{busy === o ? "Sending…" : o}</Button>)}
    {i.allowText && <form onSubmit={(e) => { e.preventDefault(); void send(text); }}>
      <input class="input" value={text} maxLength={4000} placeholder={i.options ? "Or type an answer…" : "Type your answer…"} aria-label="Your answer" onInput={(e) => setText(e.currentTarget.value)} />
      <IconButton type="submit" icon="send" label="Send answer" disabled={!text.trim() || !!busy} />
    </form>}
  </div>;
}

function NoteRow({ g, needs }: { g: Group; needs?: boolean }) {
  const top = g.items[0]!, fresh = g.items.filter((i) => !i.read), target = fresh.at(-1) ?? top; // from the first one you have not seen
  const people = namesOf(fresh.length ? fresh : [top]), title = needs || g.items.length === 1 || !top.chat ? top.title : top.desk ? people || top.title : top.chat;
  const where = [title === top.chat ? "" : top.desk ? "Direct message" : top.chat, top.device, ago(top.ts)].filter(Boolean).join(" · ");
  const said = title === top.title || !top.body ? top.body : `${top.title.includes(top.who?.name ?? "\0") ? top.who!.name + ": " : ""}${top.body}`;
  const open = () => { const ids = fresh.filter((i) => !i.ask).map((i) => i.id); if (ids.length) void markRead(ids); };
  return <li class={"note" + (g.unread ? " unread" : "") + (top.level === "error" ? " note-bad" : "")}>
    <a class="note-main" href={noticeHref(target)} onClick={open}>
      <Faces list={g.items} />
      <span class="note-text">
        <span class="note-title"><b class="truncate">{title}</b>{g.unread > 1 && <span class="seg-n">{g.unread}</span>}</span>
        {(said || title !== top.title) && <span class={"note-body" + (needs ? " whole" : "")}>{said || top.title}</span>}
        <span class="faint xs truncate">{!needs && g.unread > 1 && title === top.chat && people ? `${people} · ` : ""}{where}</span>
      </span>
    </a>
    <IconButton icon="x" class="note-x" label={top.ask && needs ? "Dismiss (the question stays open in its chat)" : "Remove"} onClick={() => void markRead(g.items.map((i) => i.id), true)} />
    {needs && top.ask && (top.options || top.allowText) && <QuickAnswer i={top} />}
  </li>;
}

/** What needs you, then what happened (shown under Chats). */
export function Notifications() {
  const { items: list, error: err } = useInbox();
  const [shown, setShown] = useState(20), [sheet, setSheet] = useState(false);
  useEffect(() => { void loadInbox(); }, []);
  const { needs, updates } = groupNotices(list ?? []), read = (list ?? []).filter((i) => !i.read && !needsYou(i)).map((i) => i.id);
  const rest = updates.flatMap((g) => g.items.map((i) => i.id));
  return <div class="notes">
    {err && <ErrorBox msg={err} retry={() => void loadInbox()} />}
    {needs.length > 0 && <section aria-label="Needs you">
      <h3 class="notes-head">Needs you</h3>
      <ul>{needs.map((g) => <NoteRow key={g.key} g={g} needs />)}</ul>
    </section>}
    <section aria-label="Updates">
      <h3 class="notes-head"><span class="grow">Updates</span>
        {read.length > 0 && <IconButton icon="check" label="Mark all updates read" onClick={() => void markRead(read)} />}
        {rest.length > 0 && <IconButton icon="trash" label="Remove all updates" onClick={() => { if (confirm("Remove all updates? Open questions stay.")) void markRead(rest, true); }} />}
        <IconButton icon="settings" label="Notification settings" onClick={() => setSheet(true)} /></h3>
      {!list && !err ? <Spinner /> : updates.length ? <ul>{updates.slice(0, shown).map((g) => <NoteRow key={g.key} g={g} />)}</ul>
        : list && <Empty icon="bell" title={needs.length ? "No updates" : "All quiet"}>Finished replies, questions and problems from your agents show up here.</Empty>}
      {updates.length > shown && <Button sm block onClick={() => setShown(shown + 20)}>Show more</Button>}
    </section>
    {sheet && createPortal(<Sheet title="Notifications" onClose={() => setSheet(false)}><AlertSettingsForm /></Sheet>, document.body)}
  </div>;
}

// ---------------- settings ----------------
function Toggle({ title, text, on, disabled, onChange }: { title: string; text: string; on: boolean; disabled?: boolean; onChange: () => void }) {
  return <div class="row alert-row"><div class="grow"><div class="card-title">{title}</div><div class="faint small">{text}</div></div>
    <Button sm disabled={disabled} aria-pressed={on} aria-label={title} class={on ? "btn-on" : ""} onClick={onChange}>{on ? "On" : "Off"}</Button></div>;
}
/** For the list's settings button and the Account page. */
export function AlertSettingsForm() {
  const settings = useAlerts(), [here, setHere] = useState(notificationsOn()), [closed, setClosed] = useState(pushOn()), [busy, setBusy] = useState(false);
  const quiet = parseQuiet(settings?.quiet), zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const run = async (f: () => Promise<unknown>) => { setBusy(true); try { await f(); } catch (e) { toast((e as Error).message, true); } setBusy(false); setHere(notificationsOn()); setClosed(pushOn()); };
  const allow = async () => { if (!await enableNotifications()) throw new Error(notificationHelp()); };
  const setQuiet = (from: string, to: string) => { if (from && to) void run(() => setAlerts({ quiet: `${from}-${to} ${quiet?.zone ?? zone}` })); };
  return <div class="alert-settings">
    <Toggle title="Alerts from an open tab" text="While Doroko is open in the background." on={here} disabled={busy}
      onChange={() => void run(async () => { if (here) { disableNotifications(); if (pushOn()) await disablePush(); } else await allow(); })} />
    <Toggle title="Alerts when Doroko is closed" text={pushSupported() ? "Your devices encrypt them for this browser. Its push service only sees that an alert came, and when." : notificationHelp()} on={closed} disabled={busy || !pushSupported()}
      onChange={() => void run(async () => { if (closed) await disablePush(); else { await allow(); await enablePush(); toast("This browser gets alerts now, also when Doroko is closed"); } })} />
    {closed && <Button sm disabled={busy} onClick={() => void run(() => setAlerts({ test: pushIdHere() }))}>Send a test alert</Button>}
    <Toggle title="Quiet hours" text={quiet ? `Nothing alerts you then, on any browser. It waits in the list. (${quiet.zone})` : "No alerts during hours you pick."} on={!!quiet} disabled={busy || !settings}
      onChange={() => void run(() => setAlerts({ quiet: quiet ? null : `22:00-08:00 ${zone}` }))} />
    {quiet && <div class="quiet-hours"><input class="input" type="time" aria-label="Quiet from" value={quiet.from} onChange={(e) => setQuiet(e.currentTarget.value, quiet.to)} /> to <input class="input" type="time" aria-label="Quiet until" value={quiet.to} onChange={(e) => setQuiet(quiet.from, e.currentTarget.value)} /></div>}
    <p class="faint small">Alerts show who it is and the start of what they wrote. Choose per chat in the chat's menu, under Notifications.</p>
  </div>;
}

const RULES: Record<AlertRule, string> = { all: "Every finished reply, message and question.", needed: "Only questions for you, and failures.", mute: "Nothing. Questions still wait in the list." };
/** Which notifications one conversation (with its side threads) sends. */
export function ChatAlerts({ chat, onClose }: { chat: string; onClose: () => void }) {
  const settings = useAlerts(), rule: AlertRule = settings?.chats[chat] ?? "all", [busy, setBusy] = useState(false);
  const pick = async (r: AlertRule) => { if (busy) return; setBusy(true); try { await setAlerts({ chat: { id: chat, rule: r } }); } catch (e) { toast((e as Error).message, true); } setBusy(false); };
  return <Sheet title="Notifications from this chat" onClose={onClose}>
    {!settings ? <Spinner /> : <><Segmented label="Notifications from this chat" value={rule} options={[["all", "Everything"], ["needed", "Only when needed"], ["mute", "Muted"]]} onChange={(r) => void pick(r)} />
      <p class="small faint">{RULES[rule]}</p></>}
  </Sheet>;
}
