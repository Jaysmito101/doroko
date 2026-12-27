import { expect, test } from "bun:test";
import { available, capabilities, capability } from "./registry.ts";

const session = (hooks: any) => ({ mode: "chat", hooks } as any);

test("an agent gets only what cannot touch files, run commands or start chats, and a normal chat gets none of its own", () => {
  const mind = session({ mind: {}, persona: {} }), ids = capabilities(mind).map((c) => c.id).sort();
  expect(ids).toEqual(["ask", "chats", "errand", "helper", "memory", "notify", "personality", "progress", "room", "team", "when"]);
  expect(capabilities(mind).find((c) => c.id === "personality")!.actions.some((a) => ["use", "create"].includes(a.name))).toBe(false);
  for (const id of ["shell", "process", "conversations", "agents", "remote", "secret", "tunnel", "tools", "checkpoint", "media"]) expect(available(capability(id)!, mind)).toBe(false);
  const chat = capabilities(session({})).map((c) => c.id);
  for (const id of ["helper", "room", "chats", "memory", "errand", "team", "when"]) expect(chat).not.toContain(id);
});

test("a chat's own agent can reach the person's agents only when there are some, and a mentor never can", () => {
  expect(available(capability("team")!, session({ team: {} }))).toBe(true);
  expect(available(capability("team")!, session({}))).toBe(false);
  expect(available(capability("team")!, session({ team: {}, mentor: {} }))).toBe(false);
});
