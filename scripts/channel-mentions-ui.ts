import { expect, spyOn } from "bun:test";
import { Window } from "happy-dom";
import { CHANNEL_AGENT, CHANNEL_WS } from "../shared/channel.ts";

async function main() {
  const browser = new Window({ url: "http://localhost/" });
  const globals = new Map<string, PropertyDescriptor | undefined>();
  const expose = (key: string, value: unknown) => {
    if (!globals.has(key)) globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  expose("window", browser);
  expose("document", browser.document);
  for (const key of ["HTMLElement", "HTMLTextAreaElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "PointerEvent", "MutationObserver", "ResizeObserver", "navigator", "location", "history", "sessionStorage", "localStorage"] as const) expose(key, browser[key]);
  expose("requestAnimationFrame", browser.requestAnimationFrame.bind(browser));
  expose("cancelAnimationFrame", browser.cancelAnimationFrame.bind(browser));
  expose("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  expose("innerHeight", 800);
  expose("scrollTo", () => {});
  expose("addEventListener", browser.addEventListener.bind(browser));
  expose("removeEventListener", browser.removeEventListener.bind(browser));
  expose("WebSocket", class { constructor() { throw new Error("no test websocket"); } });

  const [{ h, render }, api, { ThreadPane }] = await Promise.all([import("preact"), import("../web/api.ts"), import("../web/chat/pane.tsx")]);
  let request: ReturnType<typeof spyOn> | undefined;
  const root = document.createElement("div");
  try {
    let payload: Record<string, unknown> | undefined;
    const methods: string[] = [], threadId = "c3".repeat(8), person = { id: "a1".repeat(8), name: "Annika" };
    const meta = { id: threadId, agent: CHANNEL_AGENT, ws: CHANNEL_WS, title: "mentions", createdAt: Date.now(), updatedAt: Date.now(), turns: 0, running: false, agents: true };
    request = spyOn(api, "rpc").mockImplementation(async (_device, method, params = {}) => {
      methods.push(method);
      if (method === "chat.send") payload = params;
      if (method === "chat.thread") return { thread: meta, rev: 1, turns: [], total: 0, boot: "test" } as any;
      if (method === "persona.list") return { settings: { enabled: true }, personas: [person], runs: [], scout: false } as any;
      if (method === "agent.models") return { models: [], defaultModel: "" } as any;
      return meta as any;
    });
    document.body.append(root);
    render(h(ThreadPane, { devId: "device", wsId: CHANNEL_WS, base: [], threadId, installed: [], sideToggle: null,
      onChanged: () => {}, onDelete: () => {}, onRename: async () => {} }), root);

    await Bun.sleep(80);
    const input = root.querySelector("textarea")!;
    input.value = "@"; input.setSelectionRange(1, 1); input.dispatchEvent(new Event("input", { bubbles: true }));
    await Bun.sleep(160);
    expect(root.querySelector('[role="listbox"]')).not.toBeNull();
    expect(root.querySelector(".suggest-opt")?.textContent).toContain("Annika");
    expect(root.querySelector('button[aria-label="Tag a file"]')).toBeNull();
    expect(methods).not.toContain("fs.tree"); expect(methods).not.toContain("fs.find");

    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    await Bun.sleep(0);
    expect(input.value).toBe("@Annika ");
    root.querySelector<HTMLButtonElement>(".composer-send")!.click();
    await Bun.sleep(0);
    expect(payload).toMatchObject({ ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: threadId, prompt: "@Annika", participate: true, tag: [person.id], only: true });
    expect(payload).not.toHaveProperty("mentions");
    console.log("PASS ThreadPane person picker and channel tag payload");
  } finally {
    request?.mockRestore();
    render(null, root);
    root.remove();
    browser.close();
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

try {
  await main();
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}
