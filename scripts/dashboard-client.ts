import { ed25519 } from "@noble/curves/ed25519.js";
import { handshakeText, isDeviceAuth } from "../shared/dashauth.ts";
import { parseDashEvent, type DashEvent } from "../shared/protocol.ts";
import { initiateKeyExchange, type PqEnvelope, type PqSession } from "../shared/pqc.ts";
import { RPC_DEFAULT_TIMEOUT_MS, RPC_TIMEOUT_MS } from "../shared/rpc.ts";

type Reply = { status: number; data: any };
type Pending = { timer: ReturnType<typeof setTimeout>; resolve: (value: unknown) => void; reject: (error: Error) => void };
type Kx = ReturnType<typeof initiateKeyExchange>;

const unhex = (value: string) => Uint8Array.from(value.match(/.{2}/g) ?? [], (pair) => parseInt(pair, 16));

/** Small protocol client for integration/UI scripts; every dashboard frame and device RPC uses the production E2E path. */
export function createEncryptedDashboardClient(base: string, cookie: string, deviceKey: (deviceId: string) => string | undefined) {
  let socket: WebSocket | undefined;
  let ready: Promise<void> | undefined;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((error: Error) => void) | undefined;
  let outer: PqSession | undefined;
  let outerKx: Kx | undefined;
  let handshakeFinishing = false;
  let early: Extract<DashEvent, { t: "e2e" }>[] = [];
  let tx = Promise.resolve();
  let rx = Promise.resolve();
  let seq = 0;
  const pending = new Map<string, Pending>();
  const sessions = new Map<string, PqSession>();
  const handshakes = new Map<string, Promise<PqSession>>();
  const listeners = new Set<(event: DashEvent) => void>();

  const settle = (id: string, run: (p: Pending) => void) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    run(p);
  };
  const failAll = (error: Error) => {
    rejectReady?.(error);
    rejectReady = undefined;
    for (const id of pending.keys()) settle(id, (p) => p.reject(error));
  };
  const receive = (env: Extract<DashEvent, { t: "e2e" }>, session: PqSession) => {
    const run = async () => {
      const payload = await session.decrypt<unknown>("s", env);
      const event = parseDashEvent(JSON.stringify(payload));
      if (!event) throw new Error("invalid encrypted dashboard response");
      if (event.t === "rpc_res") {
        settle(event.id, (p) => event.ok ? p.resolve(event.result) : p.reject(new Error(event.error)));
      } else if (event.t === "api_res") {
        settle(event.id, (p) => p.resolve(event));
      } else {
        listeners.forEach((listener) => listener(event));
      }
    };
    rx = rx.then(run, run);
    void rx.catch((error) => failAll(error instanceof Error ? error : new Error(String(error))));
  };

  const connect = (): Promise<void> => {
    if (ready) return ready;
    const kx = initiateKeyExchange();
    outerKx = kx;
    ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    socket = new WebSocket(base.replace(/^http/, "ws") + "/ws/dashboard", { headers: { origin: base, cookie } } as any);
    socket.onopen = () => socket?.send(JSON.stringify({ t: "e2e_open", ...kx.offer }));
    socket.onmessage = (message) => {
      const event = parseDashEvent(String(message.data));
      if (!event) { socket?.close(1008, "invalid dashboard frame"); failAll(new Error("invalid dashboard frame")); return; }
      if (event.t === "e2e_open") {
        if (outer || outerKx !== kx) { socket?.close(1008, "unexpected e2e handshake"); failAll(new Error("unexpected e2e handshake")); return; }
        outerKx = undefined;
        handshakeFinishing = true;
        void kx.finish(event).then((session) => {
          outer = session;
          handshakeFinishing = false;
          resolveReady?.();
          resolveReady = undefined;
          rejectReady = undefined;
          for (const buffered of early) receive(buffered, session);
          early = [];
        }).catch((error) => { handshakeFinishing = false; failAll(error instanceof Error ? error : new Error(String(error))); });
        return;
      }
      if (event.t === "e2e") {
        if (!outer) {
          if (outerKx || handshakeFinishing) { early.push(event); return; }
          socket?.close(1008, "e2e session not opened");
          failAll(new Error("e2e session not opened"));
          return;
        }
        receive(event, outer);
        return;
      }
      socket?.close(1008, "unencrypted dashboard frame");
      failAll(new Error("unencrypted dashboard frame"));
    };
    socket.onerror = () => failAll(new Error("dashboard socket failed"));
    socket.onclose = () => failAll(new Error("dashboard socket closed"));
    return ready;
  };

  const sendMessage = async (body: Record<string, unknown>) => {
    await connect();
    const run = async () => {
      const session = outer;
      const ws = socket;
      if (!session || !ws || ws.readyState !== WebSocket.OPEN) throw new Error("dashboard connection lost");
      const env = await session.encrypt("c", body);
      if (outer === session && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "e2e", ...env }));
      else throw new Error("dashboard connection lost");
    };
    tx = tx.then(run, run);
    return tx;
  };

  const requestMessage = (id: string, body: Record<string, unknown>, timeout: number): Promise<unknown> => {
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => settle(id, (p) => p.reject(new Error("dashboard request timed out"))), timeout);
      pending.set(id, { timer, resolve, reject });
    });
    void sendMessage(body).catch((error) => settle(id, (p) => p.reject(error instanceof Error ? error : new Error(String(error)))));
    return response;
  };

  const rawRpc = async (deviceId: string, method: string, params: Record<string, unknown>, timeoutOverride?: number): Promise<unknown> => {
    await connect();
    seq = (seq + 1) % 0x7fffffff;
    const id = `${Date.now().toString(36)}_${seq.toString(36)}`;
    const body = { t: "rpc", id, dev: deviceId, method, params };
    const timeout = (timeoutOverride ?? RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS) + 10_000;
    return requestMessage(id, body, timeout);
  };

  const ensureDeviceSession = (deviceId: string): Promise<PqSession> => {
    const existing = sessions.get(deviceId);
    if (existing) return Promise.resolve(existing);
    const inProgress = handshakes.get(deviceId);
    if (inProgress) return inProgress;
    const task = (async () => {
      const kx = initiateKeyExchange();
      const answer = await rawRpc(deviceId, "e2e.open", kx.offer as unknown as Record<string, unknown>, 20_000) as any;
      const auth = answer?.auth;
      const expected = deviceKey(deviceId);
      let valid = false;
      try {
        valid = !!expected && isDeviceAuth(auth) && auth.idpk === expected
          && ed25519.verify(unhex(auth.sig), new TextEncoder().encode(handshakeText("rpc", deviceId, String(answer.sid ?? ""), kx.offer, answer)), unhex(auth.idpk));
      } catch { valid = false; }
      if (!valid) throw new Error("device E2E handshake was not authenticated");
      const session = await kx.finish(answer);
      sessions.set(deviceId, session);
      return session;
    })().finally(() => handshakes.delete(deviceId));
    handshakes.set(deviceId, task);
    return task;
  };

  const rpc = async (deviceId: string, method: string, raw: Record<string, unknown> = {}): Promise<Reply> => {
    const timeout = RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const session = await ensureDeviceSession(deviceId);
        const env = await session.encrypt("c", { method, params: raw });
        try {
          const encryptedReply = await rawRpc(deviceId, "e2e.rpc", env as unknown as Record<string, unknown>, timeout) as PqEnvelope;
          const inner = await session.decrypt<{ ok: boolean; result?: unknown; error?: string }>("s", encryptedReply);
          if (inner.ok) return { status: 200, data: { result: inner.result } };
          if (inner.error === "not available from the dashboard") return { status: 403, data: { error: inner.error } };
          if (inner.error === "invalid request") return { status: 400, data: { error: inner.error } };
          return { status: 422, data: { error: inner.error ?? "device error" } };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (attempt === 0 && /unknown e2e session|mismatched e2e session|replayed|out-of-window/i.test(message)) {
            sessions.delete(deviceId);
            continue;
          }
          throw error;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = /offline/.test(message) ? 409 : /timed out|did not respond in time/.test(message) ? 504 : 422;
        return { status, data: { error: message } };
      }
    }
    return { status: 422, data: { error: "e2e handshake failed" } };
  };

  const api = async (path: string, method: string, csrf: string, body?: unknown): Promise<Reply> => {
    await connect();
    seq = (seq + 1) % 0x7fffffff;
    const id = `${Date.now().toString(36)}_${seq.toString(36)}`;
    const result = await requestMessage(id, { t: "api", id, path, method, csrf, ...(body !== undefined ? { body } : {}) }, 70_000) as Extract<DashEvent, { t: "api_res" }>;
    return { status: result.status, data: result.data };
  };

  const subscribe = (items: { dev: string; ws: string }[]) => sendMessage({ t: "sub", items });
  const onEvent = (listener: (event: DashEvent) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

  return {
    connect,
    rpc,
    api,
    subscribe,
    onEvent,
    close: () => { socket?.close(1000); failAll(new Error("dashboard client closed")); },
  };
}
