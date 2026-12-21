import { HEARTBEAT_MS } from "../shared/protocol.ts";

export function retryDelay(attempt: number) {
  return Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6)) * (0.5 + Math.random() / 2);
}

// Bun handles WebSocket control frames independently of Doroko's application heartbeat.
export function watchServer(socket: WebSocket, timeout: (reason: string) => void, interval = HEARTBEAT_MS) {
  const sock = socket as WebSocket & Pick<Bun.WebSocket, "ping" | "terminate">;
  let welcomed = false, missed = 0;
  const pong = () => { if (welcomed) missed = 0; };
  sock.addEventListener("pong", pong);
  const timer = setInterval(() => {
    if (++missed >= 3) {
      stop();
      timeout(welcomed ? "server heartbeat timed out" : "server handshake timed out");
      sock.terminate();
      return;
    }
    if (welcomed && sock.readyState === 1) {
      sock.ping();
      sock.send(JSON.stringify({ t: "beat" }));
    }
  }, interval);
  function stop() {
    clearInterval(timer);
    sock.removeEventListener("pong", pong);
  }
  return { welcome() { welcomed = true; missed = 0; }, stop };
}
