import { useEffect, useState } from "preact/hooks";
import { parseNotice, type InboxItem } from "../shared/bridge.ts";
import { openNotice } from "./accountkey.ts";
import { ago, api, rpc, toast } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";

import { disableNotifications, enableNotifications, notificationsOn, notificationState } from "./prefs.ts";
import { href } from "./router.ts";
import { Button, Card, Empty, ErrorBox, Spinner } from "./ui.tsx";

/**
 * Notifications: what agents sent you (questions waiting for an answer, notifications, schedules that could not run), from every device.
 * One small store keeps the nav badge, the page and the live toasts in step.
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
    const previous = items && new Set(items.map(i => i.id));
    decoded.clear();
    items = [];
    result.forEach((item, index) => {
      if (!item) return;
      decoded.set(sorted[index]!.sealed, item);
      items!.push(item);
      if (previous && !previous.has(item.id) && !item.read && !seenHere(item)) show(item);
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
async function markRead(ids = (items ?? []).map(i => i.id), clear = false) {
  if (!ids.length) return;
  const epoch = generation;
  if (items) for (const i of items) if (ids.includes(i.id)) i.read = true;
  unread = items?.filter(i => !i.read).length ?? 0;
  emit();
  const updated = await Promise.all(sources.map(dev => rpc(dev, "inbox.update", { ids, clear }).catch(() => false)));
  if (epoch !== generation) return;
  if (!updated.some(Boolean)) { error = "Could not update the inbox."; emit(); }
  else await loadInbox();
}
/** The conversation open in a visible tab: its notices count as seen (you are looking at the question). */
let viewing: { dev: string; thread: string } | null = null;
const seenHere = (i: InboxItem) => !!viewing && !document.hidden && !!i.thread && i.dev === viewing.dev && i.thread === viewing.thread;

/** Mark this conversation's unread notices read: you have it open, so you have seen (and can answer) what they announce. */
export function markThreadSeen(dev: string, thread: string) {
  const ids = (items ?? []).filter((i) => !i.read && i.dev === dev && i.thread === thread).map((i) => i.id);
  if (ids.length) void markRead(ids);
}

/** While a conversation is open: mark its notices read now, again whenever the tab comes back into view, and as new ones arrive. */
export function useSeenThread(dev: string, thread: string) {
  useEffect(() => {
    if (!thread) return;
    const me = { dev, thread };
    viewing = me;
    const look = () => { if (!document.hidden) markThreadSeen(dev, thread); };
    look();
    const unsub = () => { subs.delete(look); };
    subs.add(look); // the inbox (re)loaded: this conversation's items may be in it now
    document.addEventListener("visibilitychange", look);
    return () => { if (viewing === me) viewing = null; unsub(); document.removeEventListener("visibilitychange", look); };
  }, [dev, thread]);
}

function useInbox() {
  const [, set] = useState(0);
  useEffect(() => { const f = () => set((n) => n + 1); subs.add(f); return () => { subs.delete(f); }; }, []);
  return { items, unread, error };
}

export const threadHref = (i: InboxItem) => i.thread ? href(["c", i.dev, i.ws, i.thread]) : href(["d", i.dev, "w", i.ws, "agent", "chat"]);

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
    return () => {
      generation++;
      items = null; unread = 0; error = ""; sources = []; decoded.clear();
      clearInterval(timer);
      window.removeEventListener("doroko:inbox", refresh);
      window.removeEventListener("online", refresh);
    };
  }, []);
  return useInbox().unread;
}

/** A live notice (already opened): into the list, a toast, and a generic browser notification when the tab is in the background. */
function show(i: InboxItem) {
  toast(i.kind === "ask" ? `Agent question: ${i.body.split("\n")[0]!.slice(0, 90)}` : i.title, i.level === "error");
  if (document.hidden && notificationsOn()) {
    // Deliberately generic: nothing an agent wrote appears on a lock screen.
    try {
      const n = new Notification(i.kind === "ask" ? "An agent is asking you something" : "Doroko", { body: i.kind === "ask" ? `On ${i.device}. Open Doroko to answer.` : `New notification from an agent on ${i.device}.`, tag: "doroko-inbox-" + i.id });
      n.onclick = () => { window.focus(); location.hash = threadHref(i); n.close(); };
    } catch { /* only possible from a service worker on some browsers */ }
  }
}

const ICON: Record<InboxItem["kind"], IconName> = { ask: "message", notify: "info", schedule: "history" };

/** What agents sent you, newest first (shown under Chats). */
export function Notifications() {
  const { items: list, unread: n, error: err } = useInbox();
  const [notif, setNotif] = useState(notificationsOn()), [shown, setShown] = useState(20);
  useEffect(() => { void loadInbox(); }, []);
  const open = (i: InboxItem) => { if (!i.read) void markRead([i.id]); location.hash = threadHref(i); };
  const clear = async () => { if (!confirm("Clear all notifications? This removes every item.")) return; await markRead(undefined, true); };
  const toggleNotif = async () => {
    if (notif) { disableNotifications(); setNotif(false); return; }
    const on = await enableNotifications(); setNotif(on);
    if (!on) toast(notificationState() === "denied" ? "Notifications are blocked for this site in the browser settings" : "Notifications are not available in this browser", true);
  };
  return (
    <>
      <div class="stack">
        {err && <ErrorBox msg={err} retry={() => void loadInbox()} />}
        {!list && !err ? <Spinner /> : list && list.length === 0 ? <Card><Empty icon="message" title="Nothing yet">
          <p class="small">Questions and notifications from your agents show up here. Agents get the ability to send them automatically.</p>
        </Empty></Card> : list && <div class="list">{list.slice(0, shown).map((i) => (
          <button type="button" class={"item inbox-item" + (i.read ? "" : " unread") + (i.level === "error" ? " lvl-error" : i.level === "warn" || i.kind === "ask" ? " lvl-warn" : i.level === "success" ? " lvl-ok" : "")} key={i.id} onClick={() => open(i)}>
            <span class="inbox-ico"><Icon name={ICON[i.kind]} size={16} /></span>
            <span class="item-main"><span class="item-title">{i.title}</span>{i.body && <span class="item-sub inbox-body">{i.body}</span>}
              <span class="faint xs">{i.device} · {ago(i.ts)}</span></span>
            {!i.read && <span class="unread-dot" aria-label="unread" />}
          </button>
        ))}</div>}
        {!!list && list.length > shown && <div class="row chats-more"><span class="faint xs">{shown} of {list.length}</span><Button sm onClick={() => setShown(shown + 20)}>Show more</Button></div>}
        <div class="row wrap">
          {n > 0 && <Button sm icon="check" onClick={() => void markRead()}>Mark all read</Button>}
          <Button sm icon="info" onClick={() => void toggleNotif()}>{notif ? "Browser notifications: on" : "Turn on browser notifications"}</Button>
          {!!list?.length && <Button sm ghost danger icon="trash" onClick={() => void clear()}>Clear all</Button>}
        </div>
        <p class="faint xs">Notifications appear while Doroko is open in a tab, and say only that something arrived, never what. Items are kept for 30 days.</p>
      </div>
    </>
  );
}
