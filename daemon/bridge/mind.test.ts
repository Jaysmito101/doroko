import { expect, test } from "bun:test";
import { available, capabilities, capability, invoke, resolve, route } from "./registry.ts";

const session = (hooks: any) => ({ mode: "chat", hooks, used: new Map() } as any);
const ids = (hooks: any) => capabilities(session(hooks)).map((c) => c.id);
const names = (hooks: any, id: string) => capabilities(session(hooks)).find((c) => c.id === id)!.actions.map((a) => a.name);

test("an agent shares chat, triggers and the ways to show and ask with a normal chat, and never gets the person's secrets, shell or files", () => {
  const mind = session({ mind: {} });
  expect(ids({ mind: {} }).sort()).toEqual(["agents", "ask", "chat", "code", "devices", "helper", "notify", "plan", "progress", "room", "triggers", "visual", "widget"]);
  for (const id of ["shell", "process", "remote", "secret", "tunnel", "tools", "checkpoint", "media", "review"]) expect(available(capability(id)!, mind)).toBe(false);
  for (const id of ["helper", "room"]) expect(ids({})).not.toContain(id);
  expect(names({ mind: {} }, "chat")).toEqual(["people", "work", "workspaces", "list", "search", "read", "send", "wait", "threads", "invite", "reading", "react", "board", "notes", "poll", "asset"]);
});

test("channel work uses validated card inputs and calls the channel host", async () => {
  const calls: unknown[] = [];
  const mind = session({ mind: {}, channelWork: true, team: { work: async (q: unknown) => { calls.push(q); return {}; } } });
  const work = resolve("chat.work", mind);
  await expect(invoke(mind, work, { action: "start", card: "1", dev: "desk", ws: "../app", text: "Build" })).rejects.toThrow("required");
  await invoke(mind, work, { action: "start", card: "1", dev: "desk", ws: "app", text: "Build" });
  expect(calls).toEqual([{ action: "start", card: "1", dev: "desk", ws: "app", text: "Build" }]);
});

test("a chat's own agent can reach the person's agents only when there are some, and a mentor can neither message nor schedule", () => {
  expect(names({ team: {} }, "chat")).toContain("people"); expect(names({}, "chat")).not.toContain("people");
  expect(names({ team: {}, mentor: {} }, "chat").sort()).toEqual(["list", "profile", "read", "shared", "threads"]);
  expect(names({ mentor: {} }, "triggers")).toEqual(["wait", "check", "cancel"]);
  expect(() => resolve("chat.people", session({}))).not.toThrow();
  expect(invoke(session({ mentor: {} }), resolve("triggers.schedule", session({ mentor: {} })), { task: "x", inMinutes: 1 })).rejects.toThrow(/not available/);
  expect(invoke(session({ team: {}, mentor: {} }), resolve("chat.send", session({ mentor: {} })), { to: "@Tom", message: "x" })).rejects.toThrow(/not available/);
});

test("the same address and route run each session's own version", async () => {
  const seen: unknown[] = [], mind = session({ mind: { errand: async (e: any) => { seen.push(e); return { sent: true }; }, plan: async (...a: any[]) => { seen.push(a); return {}; } }, team: { ask: async (q: any) => { seen.push(q); return {}; } } });
  const run = (a: string, i: any) => invoke(mind, resolve(a, mind), i);
  await run("chat.send", { to: "0123456789abcdef", message: "hi" }); expect(seen.pop()).toMatchObject({ id: "0123456789abcdef", message: "hi" });
  await run("chat.send", { to: "@Tom", message: "hi" }); expect(seen.pop()).toMatchObject({ agent: "@Tom", sec: 90 });
  await expect(run("chat.send", { to: "Tom", message: "hi" })).rejects.toThrow(/chat id or/);
  await run("triggers.schedule", { task: "stretch", inMinutes: 0.5, every: 60 }); expect(seen.pop()).toEqual(["later", expect.objectContaining({ task: "stretch", afterSec: 30, every: 60 })]);
  await run("triggers.watch", { task: "look", chat: "0123456789abcdef", forMinutes: 2 }); expect(seen.pop()).toEqual(["watch", expect.objectContaining({ thread: "0123456789abcdef", durationSec: 120 })]);
  expect(route("POST", "/chat/send", mind)!.target.cap).toBe(capabilities(mind)[0]!);
  expect(route("POST", "/chat/send", session({}))!.target.cap).toBe(capabilities(session({}))[0]!);
});

test("only the main agent asks for approval", async () => {
  const { approve } = await import("./capabilities/ask.ts");
  expect(await approve(session({ mind: {} }), "k", "May I?")).toBe("yes");
  await expect(approve(session({}), "k", "May I?")).rejects.toThrow(/approval/);
});

test("a message to the person goes to them, not to an agent of that name", async () => {
  const sent: string[] = [], s = session({ mind: { dm: (m: string) => { sent.push(m); return { sent: true }; } }, channelWork: true }), send = resolve("chat.send", s);
  for (const to of ["person", "@person", "You"]) await invoke(s, send, { to, message: `for ${to}` });
  expect(sent).toEqual(["for person", "for @person", "for You"]);
  await expect(invoke(s, send, { to: "nobody", message: "x" })).rejects.toThrow('"person"');
});
