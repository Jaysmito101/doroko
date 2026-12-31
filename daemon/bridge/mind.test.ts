import { expect, test } from "bun:test";
import { available, capabilities, capability, invoke, resolve, route } from "./registry.ts";

const session = (hooks: any) => ({ mode: "chat", hooks, used: new Map() } as any);
const ids = (hooks: any) => capabilities(session(hooks)).map((c) => c.id);
const names = (hooks: any, id: string) => capabilities(session(hooks)).find((c) => c.id === id)!.actions.map((a) => a.name);

test("an agent shares chat, triggers and the ways to show and ask with a normal chat, and never gets the person's secrets, shell or files", () => {
  const mind = session({ mind: {} });
  expect(ids({ mind: {} }).sort()).toEqual(["agents", "ask", "chat", "code", "devices", "notify", "plan", "progress", "room", "triggers", "visual", "widget", "work"]);
  for (const id of ["shell", "process", "remote", "secret", "tunnel", "tools", "checkpoint", "media", "review"]) expect(available(capability(id)!, mind)).toBe(false);
  for (const id of ["work", "room"]) expect(ids({})).not.toContain(id);
  expect(names({ mind: {} }, "chat")).toEqual(["people", "list", "search", "read", "send", "wait", "threads", "invite", "reading", "react", "board", "notes", "poll", "asset"]);
});

test("a worker on a card gets nothing that waits for the person, and is told at once", async () => {
  const w = session({ worker: true, ask: () => { throw new Error("asked"); } }), all = ids({ worker: true });
  for (const id of ["ask", "plan", "review", "secret", "notify", "widget"]) expect(all).not.toContain(id);
  for (const id of ["media", "process", "checkpoint", "code", "triggers"]) expect(all).toContain(id);
  expect(names({ worker: true }, "triggers")).toEqual(["wait", "check", "cancel"]);
  await expect(invoke(w, resolve("review.request", w), { title: "x" })).rejects.toThrow("in your report"); await expect(invoke(w, resolve("ask.create", w), { question: "x" })).rejects.toThrow("Nobody follows");
  const { approve } = await import("./capabilities/ask.ts"); await expect(approve(w, "shell:x", "Allow?")).rejects.toThrow("your agent can ask them");
  for (const id of ["ask", "plan", "review", "secret"]) expect(ids({})).toContain(id); // an ordinary chat keeps them
});

test("work is one capability: a worker that reports back in a chat, cards in a channel", async () => {
  const calls: unknown[] = [], note = (...x: unknown[]) => { calls.push(x); return {}; }, last = () => calls.splice(0).at(-1);
  const links = [{ dev: "desk", ws: "app", name: "App", device: "Desk" }, { dev: "lap", ws: "app2", name: "App", device: "Laptop" }], hands = { helper: note, helperWait: note, helperTell: note, helperStop: note };
  const here = session({ mind: hands }), room = session({ mind: hands, channelWork: true, team: { work: async (q: unknown) => { calls.push(q); return {}; }, workspaces: async () => links } });
  const run = (s: any, a: string, i: any = {}) => invoke(s, resolve(a, s), i);
  expect(names({ mind: {} }, "work")).toEqual(["start", "look", "tell", "stop"]); expect(names({ mind: {}, channelWork: true }, "work")).toEqual(["start", "look", "tell", "stop", "review", "merge", "share"]);
  expect(route("POST", "/work/start", room)!.target.cap).toBe(capabilities(room).find((c) => c.id === "work")!); expect(route("POST", "/work/start", here)!.target.cap).toBe(capabilities(here).find((c) => c.id === "work")!);

  await run(here, "work.start", { task: "Look", workspace: "app", timeoutSec: 5 }); expect(last()).toEqual(["Look", "app", 5]);
  await run(here, "work.look", { timeoutSec: 9 }); expect(last()).toEqual([9]); await run(here, "work.tell", { text: "Also b.ts" }); expect(last()).toEqual(["Also b.ts"]);
  await run(here, "helper.run", { task: "Look" }); expect(last()).toEqual(["Look", undefined, undefined]); await run(here, "helper.wait"); expect(last()).toEqual([undefined]); // known from before
  expect(() => resolve("chat.work", here)).toThrow("work.start"); await expect((async () => run(here, "work.review", { card: "1", pass: true, text: "x" }))()).rejects.toThrow("not available");

  await run(room, "work.start", { card: "#1", task: "Build", workspace: "App on Desk" }); expect(last()).toEqual({ action: "start", card: "1", ws: "App on Desk", text: "Build" });
  await run(room, "work.start", { title: "Page the board", task: "Build" }); expect(last()).toEqual({ action: "start", title: "Page the board", text: "Build" });
  await run(room, "work.start", { card: "1", task: "Try it" }); expect(last()).toEqual({ action: "start", card: "1", text: "Try it" });
  await run(room, "work.look", { card: "#1" }); expect(last()).toEqual({ action: "look", card: "1", offset: 0 }); await run(room, "work.look"); expect(last()).toEqual({ action: "skill" });
  await run(room, "work.tell", { card: "1", text: "Also b.ts" }); expect(last()).toEqual({ action: "tell", card: "1", text: "Also b.ts" }); await run(room, "work.stop", { card: "1" }); expect(last()).toEqual({ action: "stop", card: "1" });
  await run(room, "work.review", { card: "1", pass: false, text: "Too slow" }); expect(last()).toEqual({ action: "review", card: "1", pass: false, text: "Too slow" });
  await run(room, "work.review", { card: "1", pass: true, text: "Works" }); expect(last()).toEqual({ action: "review", card: "1", pass: true, text: "Works" });
  await run(room, "work.share", { card: "#1", revision: 1, workspace: "app on laptop" }); expect(last()).toEqual({ action: "share", card: "1", revision: 1, dev: "lap", ws: "app2" });
  await expect(run(room, "work.share", { card: "1", revision: 1, workspace: "App" })).rejects.toThrow('"App on Laptop"');
  await expect(run(room, "work.start", { task: "Build" })).rejects.toThrow('"title"');
  await expect(run(room, "work.look", { card: "../1" })).rejects.toThrow("number of the board"); await expect(run(room, "work.review", { card: "1", text: "x" })).rejects.toThrow('"pass" is required'); expect(calls).toEqual([]);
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
