import type { ThreadSummary } from "../../shared/agentchat.ts";
import { AGENT_NAME } from "../calendar/directory.tsx";
import { href } from "../router.ts";
import { Notice } from "../ui.tsx";

/** Where a conversation lives: the global Chats page when that is where the user is, else the workspace's Agent tab. */
export const chatRoute = (global: boolean, dev: string, ws: string, thread: string) => global ? { path: ["c", dev, ws, thread], q: undefined } : { path: ["d", dev, "w", ws, "agent", "chat"], q: { t: thread } };

/** Shown in place of the composer once a conversation has moved. */
export function HandedOverNotice({ to, global = false }: { to: NonNullable<ThreadSummary["handedOver"]>; global?: boolean }) {
  const at = chatRoute(global, to.dev, to.ws, to.thread);
  return (
    <div class="pad"><Notice tone="accent" action={<a class="btn btn-sm" href={href(at.path, at.q)}>Open</a>}>
      Handed over to <b>{AGENT_NAME[to.agent] ?? to.agent}</b> on {to.device}. It continues there.
    </Notice></div>
  );
}
