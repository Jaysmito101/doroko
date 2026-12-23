import { createHash, randomBytes } from "node:crypto";
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { validDataChannelSdp } from "../shared/protocol.ts";
import { relPath } from "../shared/rpc.ts";
import { renameRetrying } from "./atomicfile.ts";
import * as fsx from "./fs.ts";
import { find } from "./search.ts";
import type { Logger } from "./log.ts";
import { resolveIn } from "./policy.ts";
import * as workspaces from "./workspaces.ts";

/**
 * Direct peer-to-peer workspace file access and transfer over WebRTC DataChannels (`werift`),
 * with an automatic chunked fallback over the encrypted device-to-device channel when peers cannot reach each other directly.
 *
 * Security boundaries:
 *   - Every remote operation resolves a registered workspace id/name on the target device (`resolveWorkspace`)
 *     and re-validates every file path with `relPath` + `resolveIn(..., { forRead: true })` (no secrets, no `.git`, no symlinks).
 *   - Strictly read-only on the peer device.
 *   - Streams binary chunks to disk via a hash-verified temporary file (no size limit over P2P, 20 MiB over the fallback).
 */

export const MAX_RELAY_FILE = 100 * 1024 * 1024;
const P2P_CHUNK = 48 * 1024; // well under werift SCTP 64 KiB maxMessageSize
const RELAY_CHUNK = 3 * 512 * 1024; // 1.5 MiB (multiple of 3 for clean base64)
const HIGH_WATER_BYTES = 512 * 1024;
const MAX_HOST_PEERS = 8;
const IDLE_MS = 120_000;
const ICE_WAIT_MS = 8_000;
const CONNECT_TIMEOUT_MS = 20_000; // ICE connectivity checks, counted from when the peer's answer is applied (not from candidate gathering or signaling)
const OP_TIMEOUT_MS = 20_000;
const STALL_MS = 60_000;
const STUN = "stun:stun.cloudflare.com:3478";
const HEX16 = /^[0-9a-f]{16}$/;
const MAX_READ_BYTES = 64 * 1024;

function iceServers(): { urls: string }[] {
  return process.env.DOROKO_P2P_NO_STUN === "1" ? [] : [{ urls: STUN }];
}

async function setLocalAndGather(pc: RTCPeerConnection, desc: RTCSessionDescriptionInit | { type: "offer" | "answer"; sdp: string }) {
  if (!iceServers().length) {
    // When STUN is disabled (local/test), werift gathers all host candidates before setLocalDescription resolves.
    await pc.setLocalDescription(desc as any);
    return;
  }
  let early: ReturnType<typeof setTimeout> | undefined;
  let resolve!: () => void;
  const gathered = new Promise<void>((res) => { resolve = res; });
  const finish = () => {
    clearTimeout(timer);
    if (early) clearTimeout(early);
    stateSub.unSubscribe();
    candSub.unSubscribe();
    resolve();
  };
  const timer = setTimeout(finish, ICE_WAIT_MS);
  const stateSub = pc.iceGatheringStateChange.subscribe((s) => {
    if (s === "complete") finish();
  });
  const candSub = pc.onIceCandidate.subscribe((c) => {
    if (!c?.candidate) return;
    if (/ typ srflx /.test(c.candidate)) {
      if (early) clearTimeout(early);
      early = setTimeout(finish, 250);
    } else {
      early ??= setTimeout(finish, 1500);
    }
  });
  await pc.setLocalDescription(desc as any);
  if (pc.iceGatheringState === "complete") finish();
  await gathered;
}

function waitBufferedLow(dc: RTCDataChannel): Promise<void> {
  if (dc.bufferedAmount <= HIGH_WATER_BYTES) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearInterval(poll);
      clearTimeout(cap);
      sub?.unSubscribe();
      resolve();
    };
    const sub = dc.bufferedAmountLow?.subscribe(() => {
      if (dc.bufferedAmount <= HIGH_WATER_BYTES) done();
    });
    const poll = setInterval(() => {
      if (dc.readyState !== "open" || dc.bufferedAmount <= HIGH_WATER_BYTES) done();
    }, 10);
    const cap = setTimeout(done, 1000);
  });
}

// ---------------- remote read-only workspace execution ----------------
export type RemoteFsParams =
  | { op: "tree"; ws: string; path?: string }
  | { op: "find"; ws: string; q: string; dirs?: boolean }
  | { op: "read"; ws: string; path: string; from?: number; lines?: number }
  | { op: "chunk"; ws: string; path: string; offset?: number };

/** `chunkMax`: the largest piece a "chunk" read returns (smaller over the device-to-device channel, whose messages are capped). */
export function executeRemoteFs(p: RemoteFsParams, chunkMax = RELAY_CHUNK): unknown | Promise<unknown> {
  const w = workspaces.resolveWorkspace(p.ws);
  switch (p.op) {
    case "tree": {
      const rel = relPath(p.path ?? "", true);
      if (rel === null) throw new Error("invalid path");
      return { workspace: { id: w.id, name: w.name }, ...fsx.tree(w.path, rel) };
    }
    case "find": {
      if (typeof p.q !== "string" || !p.q.trim()) throw new Error("query is required");
      return find(w.path, p.q.trim(), { dirs: p.dirs === true }).then((r) => ({ workspace: { id: w.id, name: w.name }, ...r }));
    }
    case "read": {
      const rel = relPath(p.path);
      if (!rel) throw new Error("invalid path");
      const full = resolveIn(w.path, rel, { forRead: true });
      const st = statSync(full);
      if (!st.isFile()) throw new Error("not a file");
      const sampleLen = Math.min(8000, st.size);
      const sample = Buffer.alloc(sampleLen);
      const fd = openSync(full, "r");
      try { readSync(fd, sample, 0, sampleLen, 0); } finally { closeSync(fd); }
      if (sample.includes(0)) return { path: rel, binary: true, size: st.size, content: "" };

      const from = Math.max(1, p.from ?? 1);
      const count = Math.max(1, Math.min(500, p.lines ?? 200));
      if (st.size > 4 * 1024 * 1024) {
        return { path: rel, binary: false, size: st.size, tooLargeForRead: true, hint: "Use remote.pull to transfer large files to your workspace." };
      }
      const allLines = readFileSync(full, "utf8").split(/\r?\n/);
      const startIdx = Math.min(allLines.length, from - 1);
      const slice = allLines.slice(startIdx, startIdx + count);
      let joined = slice.join("\n");
      let truncated = startIdx + slice.length < allLines.length;
      if (joined.length > MAX_READ_BYTES) {
        joined = joined.slice(0, MAX_READ_BYTES);
        truncated = true;
      }
      return {
        workspace: { id: w.id, name: w.name },
        path: rel,
        binary: false,
        size: st.size,
        totalLines: allLines.length,
        from,
        to: startIdx + slice.length,
        truncated,
        content: joined,
      };
    }
    case "chunk": {
      const rel = relPath(p.path);
      if (!rel) throw new Error("invalid path");
      const full = resolveIn(w.path, rel, { forRead: true });
      const st = statSync(full);
      if (!st.isFile()) throw new Error("not a file");
      if (st.size > MAX_RELAY_FILE) throw new Error(`file (${st.size} bytes) exceeds the 20 MiB limit of the fallback channel`);
      const offset = Math.max(0, p.offset ?? 0);
      const want = Math.max(0, Math.min(chunkMax, st.size - offset));
      const buf = Buffer.alloc(want);
      const fd = openSync(full, "r");
      let n = 0;
      try { n = want ? readSync(fd, buf, 0, want, offset) : 0; } finally { closeSync(fd); }
      const done = offset + n >= st.size;
      return {
        path: rel,
        size: st.size,
        offset,
        bytes: n,
        done,
        data: buf.subarray(0, n).toString("base64"),
      };
    }
  }
}

// ---------------- host peer (answers P2P offers and serves workspace files) ----------------
type HostPeer = { pc: RTCPeerConnection; idle: ReturnType<typeof setTimeout>; closed: boolean };
const hostPeers = new Set<HostPeer>();

function closeHostPeer(h: HostPeer) {
  if (h.closed) return;
  h.closed = true;
  clearTimeout(h.idle);
  hostPeers.delete(h);
  try { h.pc.close(); } catch {}
}

function touchHostPeer(h: HostPeer) {
  clearTimeout(h.idle);
  h.idle = setTimeout(() => closeHostPeer(h), IDLE_MS);
}

async function handleHostMessage(dc: RTCDataChannel, raw: unknown, logger?: Logger, touch: () => void = () => {}) {
  if (typeof raw !== "string") return;
  let req: any;
  try { req = JSON.parse(raw); } catch { return; }
  if (!req || req.t !== "req" || typeof req.reqId !== "string" || !HEX16.test(req.reqId)) return;
  const reqId: string = req.reqId;
  const sendJson = (obj: Record<string, unknown>) => {
    if (dc.readyState === "open") dc.send(JSON.stringify({ reqId, ...obj }));
  };

  try {
    if (req.op === "pull") {
      if (typeof req.ws !== "string" || !req.ws.trim()) throw new Error("workspace is required");
      const rel = relPath(req.path);
      if (!rel) throw new Error("invalid path");
      const w = workspaces.resolveWorkspace(req.ws.trim());
      const full = resolveIn(w.path, rel, { forRead: true });
      const st = statSync(full);
      if (!st.isFile()) throw new Error("not a file");

      sendJson({ t: "meta", path: rel, size: st.size, mtimeMs: st.mtimeMs });
      const hash = createHash("sha256");
      const fd = openSync(full, "r");
      const idBuf = Buffer.from(reqId, "ascii"); // always 16 bytes
      const buf = Buffer.allocUnsafe(P2P_CHUNK);
      let offset = 0;
      try {
        while (offset < st.size) {
          if (dc.readyState !== "open") throw new Error("P2P channel closed mid-transfer");
          const n = readSync(fd, buf, 0, Math.min(P2P_CHUNK, st.size - offset), offset);
          if (n <= 0) break;
          const slice = buf.subarray(0, n);
          hash.update(slice);
          // never queue more than the high-water mark, however slow the link (a big file must not pile up in memory)
          while (dc.readyState === "open" && dc.bufferedAmount > HIGH_WATER_BYTES) await waitBufferedLow(dc);
          touch(); // a long send is not an idle tunnel
          const frame = Buffer.allocUnsafe(16 + n);
          idBuf.copy(frame, 0);
          slice.copy(frame, 16);
          dc.send(frame);
          offset += n;
        }
      } finally {
        closeSync(fd);
      }
      sendJson({ t: "done", ok: true, bytes: offset, sha256: hash.digest("hex") });
      logger?.info(`p2p: sent ${rel} (${offset} bytes) from ${w.name}`);
      return;
    }

    if (req.op === "tree" || req.op === "find" || req.op === "read") {
      if (typeof req.ws !== "string" || !req.ws.trim()) throw new Error("workspace is required");
      const result = await executeRemoteFs(req as RemoteFsParams);
      sendJson({ t: "done", ok: true, result });
      return;
    }

    throw new Error(`unknown remote op "${String(req.op)}"`);
  } catch (e) {
    sendJson({ t: "done", ok: false, error: (e as Error).message });
  }
}

export async function handleOffer(logger: Logger | undefined, offerSdp: string): Promise<{ sdp: string }> {
  if (!validDataChannelSdp(offerSdp)) throw new Error("invalid WebRTC DataChannel offer");
  if (hostPeers.size >= MAX_HOST_PEERS) {
    const oldest = hostPeers.values().next().value;
    if (oldest) closeHostPeer(oldest);
  }
  const pc = new RTCPeerConnection({ iceServers: iceServers() });
  const peer: HostPeer = { pc, idle: setTimeout(() => closeHostPeer(peer), IDLE_MS), closed: false };
  hostPeers.add(peer);

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed") closeHostPeer(peer);
  };
  pc.onDataChannel.subscribe((dc) => {
    if (dc.label !== "doroko-files" || peer.closed) { try { dc.close(); } catch {} return; }
    dc.bufferedAmountLowThreshold = HIGH_WATER_BYTES / 2;
    dc.onMessage.subscribe((msg) => {
      touchHostPeer(peer);
      void handleHostMessage(dc, msg, logger, () => touchHostPeer(peer));
    });
  });

  try {
    await pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
    const answer = await pc.createAnswer();
    await setLocalAndGather(pc, answer);
    const sdp = pc.localDescription?.sdp;
    if (!validDataChannelSdp(sdp)) throw new Error("failed to create valid DataChannel SDP answer");
    return { sdp };
  } catch (e) {
    closeHostPeer(peer);
    throw e;
  }
}

// ---------------- client pool (opens & multiplexes fast P2P DataChannels to peers) ----------------
type PendingTransfer = {
  kind: "rpc" | "pull";
  onMeta?: (meta: { path: string; size: number; mtimeMs?: number }) => void;
  onChunk?: (chunk: Buffer) => void;
  resolve: (val: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type PeerClient = {
  key: string;
  device: string;
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  pending: Map<string, PendingTransfer>;
  idle: ReturnType<typeof setTimeout>;
  closed: boolean;
  openedAt: number;
};

const clients = new Map<string, PeerClient>();
const connecting = new Map<string, Promise<PeerClient>>();

function closeClient(c: PeerClient, reason = "P2P connection closed") {
  if (c.closed) return;
  c.closed = true;
  clearTimeout(c.idle);
  if (clients.get(c.key) === c) clients.delete(c.key);
  for (const [id, p] of c.pending) {
    clearTimeout(p.timer);
    c.pending.delete(id);
    p.reject(new Error(reason));
  }
  try { c.dc.close(); } catch {}
  try { c.pc.close(); } catch {}
}

function touchClient(c: PeerClient) {
  clearTimeout(c.idle);
  c.idle = setTimeout(() => closeClient(c, "idle P2P tunnel closed"), IDLE_MS);
}

/** Bytes received so far and the file's total size (-1 until known). */
export type Progress = (received: number, total: number) => void;

export type SignalFn = (device: string, offerSdp: string) => Promise<{ sdp: string }>;

/**
 * Requests to the other device over the end-to-end encrypted, account-checked channel (daemon/peer.ts): the direct channel's WebRTC setup
 * (so its DTLS fingerprints come from the authenticated device, never from the server) and the fallback when no direct path exists.
 */
async function viaPeer<T>(device: string, op: Record<string, unknown>): Promise<T> {
  const { node } = await import("./peerruntime.ts");
  return (await node().connect({ name: device })).call<T>({ op: "query", ...op } as never);
}
const defaultSignal: SignalFn = (device, sdp) => viaPeer<{ sdp: string }>(device, { q: "p2p", sdp });

async function openClient(device: string, signal: SignalFn, logger?: Logger): Promise<PeerClient> {
  const key = device.toLowerCase();
  const existing = clients.get(key);
  if (existing && !existing.closed && existing.dc.readyState === "open") {
    touchClient(existing);
    return existing;
  }
  const inflight = connecting.get(key);
  if (inflight) return inflight;

  const task = (async () => {
    const pc = new RTCPeerConnection({ iceServers: iceServers() });
    const dc = pc.createDataChannel("doroko-files", { ordered: true });
    const client: PeerClient = {
      key,
      device,
      pc,
      dc,
      pending: new Map(),
      idle: setTimeout(() => closeClient(client, "idle P2P tunnel closed"), IDLE_MS),
      closed: false,
      openedAt: 0,
    };

    let openTimer: ReturnType<typeof setTimeout> | undefined;
    let stateSub: { unSubscribe(): void } | undefined;
    let startOpenTimer = () => {};
    const opened = new Promise<void>((resolve, reject) => {
      if (dc.readyState === "open") return resolve();
      startOpenTimer = () => { openTimer = setTimeout(() => reject(new Error("WebRTC DataChannel open timed out")), CONNECT_TIMEOUT_MS); };
      stateSub = dc.stateChanged.subscribe((st) => {
        if (st === "open") { clearTimeout(openTimer); stateSub?.unSubscribe(); resolve(); }
        else if (st === "closed" || st === "closing") { clearTimeout(openTimer); stateSub?.unSubscribe(); reject(new Error("DataChannel closed during setup")); }
      });
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed") {
          clearTimeout(openTimer); stateSub?.unSubscribe();
          closeClient(client, "Direct WebRTC peer connection failed");
          reject(new Error("Direct WebRTC peer connection failed"));
        } else if (pc.connectionState === "closed" && !client.closed) {
          closeClient(client);
        }
      };
    });
    opened.catch(() => {}); // handled when awaited below; never emit an unhandled rejection if signal() throws first

    dc.onMessage.subscribe((msg) => {
      touchClient(client);
      if (typeof msg !== "string") {
        const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg as Uint8Array);
        if (buf.length < 16) return;
        const reqId = buf.subarray(0, 16).toString("ascii");
        const p = client.pending.get(reqId);
        if (p?.onChunk) p.onChunk(buf.subarray(16));
        return;
      }
      let o: any;
      try { o = JSON.parse(msg); } catch { return; }
      const p = typeof o?.reqId === "string" ? client.pending.get(o.reqId) : undefined;
      if (!p) return;
      if (o.t === "meta") {
        p.onMeta?.(o);
        return;
      }
      if (o.t === "done") {
        clearTimeout(p.timer);
        client.pending.delete(o.reqId);
        if (o.ok) p.resolve(o);
        else p.reject(new Error(o.error || "remote peer error"));
      }
    });

    try {
      const offer = await pc.createOffer();
      await setLocalAndGather(pc, offer);
      const sdp = pc.localDescription?.sdp;
      if (!validDataChannelSdp(sdp)) throw new Error("failed to create valid local DataChannel SDP");
      const ans = await signal(device, sdp);
      if (!validDataChannelSdp(ans?.sdp)) throw new Error("peer returned invalid WebRTC SDP answer");
      await pc.setRemoteDescription({ type: "answer", sdp: ans.sdp });
      startOpenTimer();
      await opened;
      clearTimeout(openTimer);
      client.openedAt = Date.now();
      clients.set(key, client);
      touchClient(client);
      logger?.info(`p2p: direct DataChannel connected to ${device}`);
      return client;
    } catch (e) {
      clearTimeout(openTimer);
      stateSub?.unSubscribe();
      closeClient(client, (e as Error).message);
      throw e;
    }
  })().finally(() => connecting.delete(key));

  connecting.set(key, task);
  return task;
}

function sendRpcOnPeer<T>(client: PeerClient, req: Record<string, unknown>, timeoutMs = OP_TIMEOUT_MS): Promise<T> {
  if (client.closed || client.dc.readyState !== "open") return Promise.reject(new Error("P2P channel is not open"));
  const reqId = randomBytes(8).toString("hex");
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      client.pending.delete(reqId);
      reject(new Error("P2P request timed out"));
    }, timeoutMs);
    client.pending.set(reqId, {
      kind: "rpc",
      resolve: (done) => resolve(done.result as T),
      reject,
      timer,
    });
    touchClient(client);
    client.dc.send(JSON.stringify({ t: "req", reqId, ...req }));
  });
}

async function pullViaPeer(
  client: PeerClient,
  ws: string,
  remotePath: string,
  destAbs: string,
  onProgress?: Progress,
): Promise<{ path: string; bytes: number; sha256: string; durationMs: number; throughputMBps: number }> {
  if (client.closed || client.dc.readyState !== "open") throw new Error("P2P channel is not open");
  const reqId = randomBytes(8).toString("hex");
  const startedAt = Date.now();
  mkdirSync(dirname(destAbs), { recursive: true });
  const tmp = join(dirname(destAbs), `.doroko-p2p-${reqId}.tmp`);
  const fd = openSync(tmp, "w", 0o644); // written synchronously, so a fast peer cannot pile chunks up in memory
  let open = true;
  const shut = () => { if (open) { open = false; closeSync(fd); } };
  const hash = createHash("sha256");
  let expectedSize = -1;
  let received = 0;

  try {
    const done = await new Promise<{ bytes: number; sha256: string }>((resolve, reject) => {
      const fail = (err: Error) => {
        clearTimeout(timer);
        client.pending.delete(reqId);
        reject(err);
      };
      // no size or duration limit: only silence ends a transfer
      const timer = setTimeout(() => fail(new Error("P2P file transfer stalled")), STALL_MS);
      client.pending.set(reqId, {
        kind: "pull",
        onMeta: (m) => {
          expectedSize = m.size;
        },
        onChunk: (chunk) => {
          timer.refresh();
          received += chunk.length;
          if (expectedSize < 0 || received > expectedSize) return fail(new Error("peer sent more data than it announced"));
          hash.update(chunk);
          onProgress?.(received, expectedSize);
          try { for (let at = 0; at < chunk.length; ) at += writeSync(fd, chunk, at); } catch (e) { fail(e as Error); }
        },
        resolve: (d) => resolve({ bytes: d.bytes, sha256: d.sha256 }),
        reject,
        timer,
      });
      touchClient(client);
      client.dc.send(JSON.stringify({ t: "req", reqId, op: "pull", ws, path: remotePath }));
    });

    shut();

    const localHash = hash.digest("hex");
    if (localHash !== done.sha256 || received !== done.bytes || (expectedSize >= 0 && received !== expectedSize)) {
      throw new Error("integrity check failed during P2P file transfer");
    }
    renameRetrying(tmp, destAbs);
    const durationMs = Math.max(1, Date.now() - startedAt);
    const throughputMBps = Number(((received / (1024 * 1024)) / (durationMs / 1000)).toFixed(2));
    return { path: remotePath, bytes: received, sha256: localHash, durationMs, throughputMBps };
  } catch (e) {
    try { shut(); } catch {}
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
    throw e;
  }
}

async function pullViaRelay(
  device: string,
  ws: string,
  remotePath: string,
  destAbs: string,
  onProgress?: Progress,
): Promise<{ path: string; bytes: number; sha256: string; durationMs: number; throughputMBps: number }> {
  const startedAt = Date.now();
  mkdirSync(dirname(destAbs), { recursive: true });
  const tmp = join(dirname(destAbs), `.doroko-relay-${randomBytes(6).toString("hex")}.tmp`);
  const stream = createWriteStream(tmp, { mode: 0o644 });
  const hash = createHash("sha256");
  let offset = 0;

  try {
    for (;;) {
      const part = await viaPeer<{ path: string; size: number; offset: number; bytes: number; done: boolean; data: string }>(device, { q: "fs", fs: { op: "chunk", ws, path: remotePath, offset } });
      onProgress?.(offset, part.size);
      if (part.data) {
        const buf = Buffer.from(part.data, "base64");
        hash.update(buf);
        stream.write(buf);
        offset += buf.length;
      }
      if (part.done || part.bytes === 0) break;
    }
    await new Promise<void>((res, rej) => {
      stream.end(() => res());
      stream.on("error", rej);
    });
    renameRetrying(tmp, destAbs);
    const durationMs = Math.max(1, Date.now() - startedAt);
    const throughputMBps = Number(((offset / (1024 * 1024)) / (durationMs / 1000)).toFixed(2));
    return { path: remotePath, bytes: offset, sha256: hash.digest("hex"), durationMs, throughputMBps };
  } catch (e) {
    try { stream.destroy(); } catch {}
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
    throw e;
  }
}

// ---------------- public peer operations ----------------
/** Run a small workspace read/tree/find on a peer device (P2P when open/connectable, otherwise the encrypted device-to-device channel). */
export async function remoteQuery<T = unknown>(
  device: string,
  params: Exclude<RemoteFsParams, { op: "chunk" }>,
  opts: { logger?: Logger; signal?: SignalFn } = {},
): Promise<{ transport: "p2p" | "relay"; data: T }> {
  try {
    const client = await openClient(device, opts.signal ?? defaultSignal, opts.logger);
    const data = await sendRpcOnPeer<T>(client, params as Record<string, unknown>);
    return { transport: "p2p", data };
  } catch {
    const data = await viaPeer<T>(device, { q: "fs", fs: params });
    return { transport: "relay", data };
  }
}

/**
 * Transfer a file from a peer device's workspace into `destAbs` over a direct P2P WebRTC DataChannel,
 * automatically falling back to chunked encrypted server relay if direct P2P cannot be established.
 */
export async function remotePullFile(
  device: string,
  ws: string,
  remotePath: string,
  destAbs: string,
  opts: { logger?: Logger; signal?: SignalFn; relayFallback?: boolean; onProgress?: Progress } = {},
): Promise<{ transport: "p2p" | "relay"; path: string; bytes: number; sha256: string; durationMs: number; throughputMBps: number; fallbackReason?: string }> {
  let fallbackReason: string | undefined;
  try {
    const client = await openClient(device, opts.signal ?? defaultSignal, opts.logger);
    const res = await pullViaPeer(client, ws, remotePath, destAbs, opts.onProgress);
    return { transport: "p2p", ...res };
  } catch (e) {
    fallbackReason = (e as Error).message;
    // Do not mask permanent remote validation/permission/path errors by re-running via relay unless transport failed
    if (opts.relayFallback === false || /no such file|protected|invalid path|unknown workspace|escapes workspace|not a file|exceeds/i.test(fallbackReason)) {
      throw e;
    }
    opts.logger?.info(`p2p: falling back to server relay for ${device}:${ws}/${remotePath} (${fallbackReason})`);
    opts.onProgress?.(0, -1); // restart the bar: the relay begins again from zero
    const res = await pullViaRelay(device, ws, remotePath, destAbs, opts.onProgress);
    return { transport: "relay", fallbackReason, ...res };
  }
}

export function status() {
  return {
    outgoing: [...clients.values()].map((c) => ({ device: c.device, state: c.dc.readyState, openedAt: c.openedAt })),
    incomingCount: hostPeers.size,
  };
}

export function closeAll() {
  for (const c of [...clients.values()]) closeClient(c, "daemon shutting down");
  for (const h of [...hostPeers]) closeHostPeer(h);
}
