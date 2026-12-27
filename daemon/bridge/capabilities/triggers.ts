import type { Action, Capability } from "../types.ts";
import { calendar } from "./calendar.ts";
import { isWait, wait } from "./wait.ts";

/** Everything that makes work happen later or when something happens: the calendar (calendar.ts) and waits (wait.ts), as one capability. */
const act = (c: Capability, name: string) => c.actions.find((a) => a.name === name)!;
const cancel: Action = {
  ...act(calendar, "cancel"), summary: "Cancel a planned task (and its queued runs) or stop a wait.",
  input: [{ name: "id", type: "id", required: true, in: "path", desc: "From triggers.schedule, triggers.list or triggers.wait." }],
  run: (s, i) => (isWait(s, i.id) ? act(wait, "cancel") : act(calendar, "cancel")).run(s, i),
};
export const triggers: Capability = {
  id: "triggers", base: "/triggers", section: "Triggers", title: "Later, repeating, or when something happens",
  summary: "Run a task at a time, after a delay or repeatedly, for you, another agent or another device; or wait for a process, port, URL, file or delay without polling.",
  use: [...calendar.use, ...wait.use], avoid: [...calendar.avoid, ...wait.avoid], rules: [...calendar.rules, ...wait.rules], related: ["process", "notify", "agents"], example: calendar.example,
  actions: [act(calendar, "schedule"), act(wait, "wait"), act(wait, "check"), act(calendar, "list"), act(calendar, "queue"), cancel],
  onClose: wait.onClose,
};
/** A mentor may wait for something, but not hand out work. */
export const waitsOnly: Capability = {
  ...triggers, title: "Wait for something", summary: wait.summary, use: wait.use, avoid: wait.avoid, rules: wait.rules, example: wait.example,
  actions: [act(wait, "wait"), act(wait, "check"), act(wait, "cancel")],
};
