import { useEffect, useState } from "preact/hooks";
import type { InboxItem } from "../shared/bridge.ts";
import { openNotice } from "./accountkey.ts";
import { ago, api, toast } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";
import { useLiveEvents } from "./live.ts";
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

/**
 * Notices a device sealed to the account's inbox key (daemon/uplink.ts): the server only stored the ciphertext. Opened here with the key this
 * browser holds; without it they say so instead of showing anything.
 */
async function reveal(i: InboxItem): Promise<InboxItem> {
  if (!i.sealed) return i;
  const o = await openNotice(i.body);
  return o ? { ...i, title: o.title, body: o.body } : { ...i, title: "Encrypted notice", body: "Enter your recovery code in Account to read encrypted notices in this browser." };
}

export async function loadInbox() {
  const r = await api<{ items: InboxItem[]; unread: number }>("/api/inbox");
  if (r.ok) { items = await Promise.all(r.data.items.map(reveal)); unread = r.data.unread; error = ""; } else error = (r.data as any)?.error ?? "could not load the inbox";
  emit();
}
async function markRead(ids?: number[]) {
  if (items) for (const i of items) if (!ids || ids.includes(i.id)) i.read = true;
  unread = items ? items.filter((i) => !i.read).length : 0; emit();
  await api("/api/inbox/read", "POST", ids ? { ids } : {});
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
  useEffect(() => { void loadInbox(); const t = setInterval(() => { if (!document.hidden) void loadInbox(); }, 120_000); return () => clearInterval(t); }, []);
  useLiveEvents((e) => {
    if (e.t === "inbox_read") { // read on this or another of your dashboards
      if (items) for (const i of items) if (e.ids === "all" || e.ids.includes(i.id)) i.read = true;
      unread = e.ids === "all" ? 0 : items ? items.filter((i) => !i.read).length : unread; emit();
      return;
    }
    if (e.t !== "notice") return;
    void reveal(e.item).then(show);
  }, []);
  return useInbox().unread;
}

/** A live notice (already opened): into the list, a toast, and a generic browser notification when the tab is in the background. */
function show(i: InboxItem) {
  items = [i, ...(items ?? []).filter((x) => x.id !== i.id)].slice(0, 100);
  if (seenHere(i)) { emit(); return; } // the question is on screen in its conversation: no toast, no badge (the subscriber marks it read)
  unread++; emit();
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
  const clear = async () => { if (!confirm("Clear all notifications? This removes every item.")) return; await api("/api/inbox", "DELETE"); await loadInbox(); };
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
