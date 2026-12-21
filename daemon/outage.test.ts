import { test, expect } from "bun:test";
import { retryDelay, watchServer } from "./serverconnection.ts";

test("extended outages retain bounded retries", () => {
  for (const attempt of [6, 50, 500, 5000]) {
    expect(retryDelay(attempt)).toBeGreaterThanOrEqual(30000);
    expect(retryDelay(attempt)).toBeLessThanOrEqual(60000);
  }
});

test("a stalled welcome times out and a replacement socket stays healthy", async () => {
  let beats = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("", { status: 503 });
    },
    websocket: {
      message(ws, raw) {
        if (String(raw) === "hello") ws.send("welcome");
        else if (JSON.parse(String(raw)).t === "beat") beats++;
      },
    },
  });
  const url = "ws://127.0.0.1:" + server.port;
  const errors: string[] = [];
  try {
    const stalled = new WebSocket(url);
    const first = watchServer(stalled, reason => errors.push(reason), 100);
    await new Promise<void>(resolve => { stalled.onclose = () => { first.stop(); resolve(); }; });
    expect(errors).toEqual(["server handshake timed out"]);
    const next = new WebSocket(url);
    const second = watchServer(next, reason => errors.push(reason), 100);
    next.onopen = () => next.send("hello");
    next.onmessage = () => second.welcome();
    try {
      for (let i = 0; i < 40 && beats < 5; i++) await Bun.sleep(50);
      expect(beats).toBeGreaterThanOrEqual(5);
      expect(errors).toHaveLength(1);
    } finally {
      second.stop();
      next.close();
    }
  } finally { server.stop(true); }
});

test("a welcomed socket that stops answering pings is terminated", async () => {
  const socket = Object.assign(new EventTarget(), {
    readyState: 1, ping() {}, send() {}, terminate() { this.readyState = 3; },
  });
  const errors: string[] = [];
  const watch = watchServer(socket as unknown as WebSocket, reason => errors.push(reason), 20);
  watch.welcome();
  try {
    for (let i = 0; i < 30 && !errors.length; i++) await Bun.sleep(10);
    expect(errors).toEqual(["server heartbeat timed out"]);
    expect(socket.readyState).toBe(3);
  } finally { watch.stop(); }
});
