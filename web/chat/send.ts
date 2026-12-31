import type { Outgoing } from "./composer.tsx";
import { tagRecipients } from "./mentions.ts";
import type { Persona } from "../../shared/persona.ts";
import type { ThreadSummary } from "../../shared/agentchat.ts";
import { sendMessage } from "./thread.tsx";

/** The exact send path used by ThreadPane, including selected IDs and legacy @handle resolution. */
export function sendThreadMessage(context: {
  devId: string; wsId: string; threadId: string; agent: string; channel: boolean; mentor?: boolean;
  choice?: { model?: string; effort?: string }; queue?: boolean; people: Pick<Persona, "id" | "name">[];
}, outgoing: Outgoing): Promise<ThreadSummary | null> {
  const recipients = tagRecipients(outgoing.text, outgoing.tags ?? [], context.people, new Set(outgoing.mentions));
  return sendMessage(context.devId, context.wsId, outgoing, {
    agent: context.agent, thread: context.threadId, ...(context.channel ? {} : context.choice), participate: !context.mentor,
    ...(context.queue && !context.channel ? { queue: true } : {}),
    ...(recipients.ids.length ? { tag: recipients.ids, only: recipients.only } : {}),
  });
}
