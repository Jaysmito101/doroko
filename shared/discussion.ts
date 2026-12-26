import type { Turn } from "./agentchat.ts";
import { handleOf, type PersonaRef } from "./persona.ts";

export type Discussion = {
  id: string; members: PersonaRef[]; next: number; passes: number;
  /** Zero means keep going while people have something to say. */
  limit: number; replies: number; paused?: string;
};

export type DiscussionRequest = { thread: string } & (
  | { action: "start"; members: string[]; text: string; limit: number }
  | { id: string; action: "message"; text: string }
  | { id: string; action: "pause" | "resume" | "end" }
  | { id: string; action: "remove"; member: string }
);

const idOf = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{16}$/.test(x);
export function discussionRequest(p: Record<string, unknown>): DiscussionRequest | null {
  const { thread, id, action, members, limit, member } = p;
  if (!idOf(thread)) return null;
  const text = typeof p.text === "string" && p.text.length <= 4000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.text) ? p.text.trim() : "";
  if (action === "start") {
    if (!text || !Array.isArray(members) || members.length < 2 || members.length > 8 || !members.every(idOf) || new Set(members).size !== members.length) return null;
    return typeof limit === "number" && Number.isInteger(limit) && limit >= 0 && limit <= 100 ? { thread, action, members, text, limit } : null;
  }
  if (!idOf(id)) return null;
  if (action === "message" && text) return { thread, id, action, text };
  if (action === "remove" && idOf(member)) return { thread, id, action, member };
  if (action === "pause" || action === "resume" || action === "end") return { thread, id, action };
  return null;
}

/** Only messages explicitly sent to this discussion. DM history and unrelated concurrent turns stay private. */
export function discussionText(room: Discussion, turns: Turn[]): string {
  const lines: string[] = [];
  for (const t of turns) {
    if (t.discussion !== room.id || t.state !== "done") continue;
    if (t.prompt) lines.push("Person: " + t.prompt);
    else if (t.persona) lines.push(t.persona.name + ": " + t.blocks.map((b) => b.k === "text" ? b.text : "").join(" "));
  }
  if (!lines.length) throw new Error("The discussion topic is no longer available.");
  const first = lines.shift()!;
  return ("Participants: " + room.members.map((p) => p.name).join(", ")).slice(0, 600) + "\n" + first + "\n" + lines.join("\n").slice(-9000);
}

export function discussionCommand(text: string, members: PersonaRef[]) {
  const command = text.toLowerCase().trim().replace(/[.!?]+$/, "");
  if (/^(?:please )?(?:stop|end)(?: (?:the |this )?(?:debate|discussion|conversation))?$/.test(command)) return { action: "end" } as const;
  if (/^(?:please )?pause(?: (?:the |this )?(?:debate|discussion))?$/.test(command)) return { action: "pause" } as const;
  if (/^(?:please )?resume(?: (?:the |this )?(?:debate|discussion))?$/.test(command)) return { action: "resume" } as const;
  const leave = /^@?(.+?),? (?:please )?leave(?: us| the discussion)?$/.exec(command);
  const hit = leave && members.find((x) => [x.name, handleOf(x.name)].some((name) => name.toLowerCase() === leave[1]));
  return hit ? { action: "remove", member: hit.id } as const : { action: "message", text } as const;
}

/** Only a direct invitation starts a group. Mentioning somebody in the subject is not an invitation. */
export function discussionInvite(text: string, people: Pick<PersonaRef, "id" | "name">[], host?: string) {
  const message = text.trim();
  const verb = /\b(?:discuss|debate|start a (?:discussion|debate|group chat))\b/i.exec(message);
  if (!verb) return;
  const before = message.slice(0, verb.index).trim();
  const after = message.slice(verb.index + verb[0].length);
  const lead = before.replace(/(?:can|could|would) you\s*(?:please)?$|please$/i, "").trim();
  if (lead && !lead.startsWith("@")) return;
  const addressed = lead + " " + (/^\s*(?:with|between)\s+(.+?)(?=\s+(?:about|on|whether|regarding|for)\b|[.:;?!]|$)/i.exec(after)?.[1] ?? "");
  const words = " " + addressed.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ") + " ";
  const members = host ? [host] : [];
  for (const p of people) {
    const name = handleOf(p.name).toLowerCase().replaceAll("-", " ");
    if (name && words.includes(" " + name + " ") && !members.includes(p.id)) members.push(p.id);
  }
  if (members.length < 2) return;
  return { members, continuous: /\b(?:until|till)\b.*\bstop\b/i.test(message) };
}
