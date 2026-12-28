import { identity } from "./identity.ts";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isIP } from "node:net";
import type { ServerWebSocket } from "bun";
import { config } from "./config.ts";
import { token } from "./crypto.ts";
import { hit, peek } from "./ratelimit.ts";
import { hasBuild, packedSize, plainBuilds, readBuild } from "./builds.ts";
import { respond, respondFile, json, err, readJson, dashboardPermissions } from "./http.ts";
import { handleAccount } from "./account.ts";
import { VISUAL_FRAME_HTML, WIDGET_FRAME_CSP, WIDGET_FRAME_HTML } from "./widgetframe.ts";
import { deviceRequest, initDeviceRequests, type Peer } from "./devicerequests.ts";
import { dismiss, invite, invited, join as joinAccount, proveDevice, type Known } from "./devices.ts";
import { forgetLegacyDevice, legacyDevice } from "./legacy.ts";
import { handleRelayChoice, relayOn } from "./relaychoice.ts";
import { handlePair } from "./pair.ts";
import { handleAccountKey } from "./accountkey.ts";
import { isOffer, offer } from "./recovery.ts";
import { MAX_SEALED, recoverPurpose } from "../shared/recovery.ts";
import { slog } from "./slog.ts";
import { admitBrowser, authenticateRequest, authorized, isRevoked, newChallenge, notePqRoot, noteRevocations, pqRootOf, revocationsOf, rootOf, takeChallenge, whenRevoked, whoIsHere, type Session } from "./auth.ts";
import { parseDeviceProof, socketText } from "../shared/identity.ts";
import { verifySig } from "../shared/account.ts";
import { broadcastOnline, closeDash, connectedBrowsers, openDash, revalidate, sendDash, type DashData, browserWires, timeWire, wireAnswered, type Wire } from "./live.ts";
import { parseDashMsg, parseDeviceMsg, validName, validOs, MAX_WS_BYTES, HEARTBEAT_MS, type DashApiMsg, type DashMsg } from "../shared/protocol.ts";
import { acceptKeyExchange } from "../shared/pqc.ts";
import { makeRelay } from "./relay.ts";
import { handleUsage, noteBrowser, sawActivity, sawDevice } from "./usage.ts";
import { validateRpc, RPC_TIMEOUT_MS, RPC_DEFAULT_TIMEOUT_MS } from "../shared/rpc.ts";
import { ed25519 } from "@noble/curves/ed25519.js";
import { keyFingerprint, trustedReleaseKeys, verifyConnectingDaemon, verifySignedRelease, type ReleasePublicKey, type SignedRelease } from "../shared/release.ts";
import { fingerprint } from "../shared/fingerprint.ts";
import { DAEMON_VERSION, DIRECT_UPDATE_PROTOCOL, PROTOCOL_VERSION, freshness, protocolOk } from "../shared/version.ts";

// ---------- static assets (loaded once into memory => no path traversal surface) ----------
const assets = new Map<string, { body: Uint8Array; type: string }>();
const webDir = join(config.distDir, "web");
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  svg: "image/svg+xml", png: "image/png", ico: "image/x-icon", json: "application/json", webmanifest: "application/manifest+json", map: "application/json",
};
function loadAssets(dir: string) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) loadAssets(p);
    else {
      const url = "/" + relative(webDir, p).split(sep).join("/");
      assets.set(url, { body: readFileSync(p), type: TYPES[e.name.split(".").pop() ?? ""] ?? "application/octet-stream" });
    }
  }
}
if (existsSync(webDir)) loadAssets(webDir);
else console.warn("warning: dist/web missing - run `bun run build:web`");

// ---------- helpers ----------
function clientIp(req: Request, srv: Bun.Server<WsData>): string {
  if (config.trustProxy) {
    const parse = (value: string | null): string | null => {
      if (!value) return null;
      const raw = value.trim();
      if (isIP(raw)) return raw;
      const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(raw)?.[1];
      if (bracketed && isIP(bracketed)) return bracketed;
      const ipv4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(raw)?.[1];
      return ipv4WithPort && isIP(ipv4WithPort) ? ipv4WithPort : null;
    };
    // Cloudflare keeps the visitor address in CF-Connecting-IP. Its optional
    // overwrite mode keeps the original IPv6 address in CF-Connecting-IPv6.
    for (const header of ["cf-connecting-ipv6", "true-client-ip", "cf-connecting-ip", "x-real-ip"]) {
      const ip = parse(req.headers.get(header));
      if (ip) return ip;
    }
    // Reverse proxies append their peer to X-Forwarded-For; take the last valid address.
    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) {
      const entries = forwarded.split(",");
      for (let i = entries.length - 1; i >= 0; i--) {
        const ip = parse(entries[i] ?? null);
        if (ip) return ip;
      }
    }
  }
  return srv.requestIP(req)?.address ?? "unknown";
}
// ---------- device connections ----------
/** `known`: who it proved to be, once it did. `legacy`: signed in the way daemons from before 0.5.15 did, and good for telling it to update or for authorizing it.
 * `limited`: why it must update first. Until then only a browser may talk to it, to approve that. */
type DeviceData = Wire & { kind: "device"; nonce: string; host: string; ip: string; legacy?: Known; known?: Known; about?: About; limited?: string; verified?: boolean; helloTimer?: ReturnType<typeof setTimeout> };
/** Daemons from this protocol on prove themselves with their credential, not with a secret this server gave them. */
const SIGNED_DEVICES = 57;
type About = { os: string; arch: string; version: string; protocol: number };
type WsData = DeviceData | DashData;
/** The connected devices. Devices choose their own ids, so one only means something within its account: the key is both. */
const conns = new Map<string, ServerWebSocket<DeviceData>>();
const at = (owner: string, dev: string) => `${owner}/${dev}`;
const keyOf = (k: Known) => at(k.owner, k.id);
const connected = (owner: string) => [...conns.values()].filter((c) => c.data.known?.owner === owner);
whoIsHere((owner) => connectedBrowsers(owner, "").length > 0 || [...conns.values()].some((c) => c.data.known?.owner === owner));
const startedAt = Date.now();
/** Sealed channels this server carries for accounts that asked it to, when WebRTC cannot connect two ends: passed on, never read. */
const relay = makeRelay({
  on: relayOn,
  device: (owner, id) => { const c = conns.get(at(owner, id)); return c?.data.known?.member ? { send: (m) => { try { c.send(JSON.stringify(m)); } catch { /* its close follows */ } }, buffered: () => c.getBufferedAmount() } : undefined; },
});
setInterval(() => relay.sweep(), 60_000).unref();

function activateDevice(ws: ServerWebSocket<DeviceData>, known: Known, about: About, limited?: string) {
  const again = ws.data.verified; // it was authorized while connected, and says who it is anew
  ws.data.known = known; ws.data.about = about; ws.data.limited = limited;
  if (again) { broadcastOnline(known.owner, known.id, !limited); return; }
  ws.data.verified = true;
  const key = keyOf(known);
  relay.dropDevice(known.owner, known.id);
  conns.get(key)?.close(4000, "replaced");
  conns.set(key, ws);
  refused.delete(key);
  ws.data.since = Date.now();
  timeWire(ws);
  broadcastOnline(known.owner, known.id, !limited);
  slog("device_connected", { device: known.id, ...(limited ? { limited: true } : {}) });
  ws.send(JSON.stringify({ t: "welcome", lastSeq: 0, protocol: PROTOCOL_VERSION, version: DAEMON_VERSION, latest: DAEMON_VERSION, ...(limited ? { limited } : {}) }));
}

// ---------- RPC relay (dashboard -> device) ----------
type RpcResult = { ok: boolean; result?: unknown; error?: string };
type Pending = { device: string; resolve: (r: RpcResult) => void; timer: ReturnType<typeof setTimeout> };
const pending = new Map<string, Pending>();
/** `device`: its account and id (see `at`). */
function callDevice(device: string, method: string, params: unknown, timeoutMs: number): Promise<RpcResult> {
  const ws = conns.get(device);
  if (!ws) return Promise.resolve({ ok: false, error: "offline" });
  return new Promise((resolve) => {
    const id = token(9);
    const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: "timeout" }); }, timeoutMs);
    pending.set(id, { device, resolve, timer });
    ws.send(JSON.stringify({ t: "rpc", id, method, params }));
  });
}
function failPending(device: string) {
  for (const [id, p] of pending) if (p.device === device) { clearTimeout(p.timer); pending.delete(id); p.resolve({ ok: false, error: "device disconnected" }); }
}
/** Let go of a connection: its device went away, or may not stay. */
function dropDevice(ws: ServerWebSocket<DeviceData>, code?: number) {
  const k = ws.data.known;
  if (!k || conns.get(keyOf(k)) !== ws) return;
  conns.delete(keyOf(k)); relay.dropDevice(k.owner, k.id); failPending(keyOf(k));
  broadcastOnline(k.owner, k.id, false);
  slog("device_disconnected", { device: k.id, code });
}
/** An account's list of removed keys grew: browsers and devices on it go now. */
whenRevoked((root) => {
  revalidate();
  for (const c of [...conns.values()]) {
    const k = c.data.known;
    if (k?.root !== root || !isRevoked(root, k.idpk)) continue;
    dropDevice(c, 4001);
    try { c.close(4001, "revoked"); } catch {}
  }
});

function dashboardPrincipal(dash: ServerWebSocket<DashData>): Session | null {
  return authorized(dash.data.root, dash.data.principalId);
}

type DashboardRpcReply = { status: number; result?: unknown; error?: string };
async function dashboardRpc(userId: string, deviceId: string, method: unknown, raw: unknown): Promise<DashboardRpcReply> {
  if (!hit(`rpc:${userId}`, 480, 60_000)) return { status: 429, error: "slow down" };
  if (method !== "e2e.open" && method !== "e2e.rpc") return { status: 403, error: "device RPC requires E2E encryption" };
  const params = validateRpc(method, raw);
  if (!params || typeof method !== "string") return { status: 400, error: "invalid rpc" };
  const r = await callDevice(at(userId, deviceId), method, params, RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS);
  if (r.ok) return { status: 200, result: r.result };
  if (r.error === "offline") return { status: 409, error: "device is offline" };
  if (r.error === "timeout") return { status: 504, error: "device did not respond in time" };
  return { status: 422, error: r.error ?? "device error" };
}

function dashboardApiAllowed(path: string, method: string): boolean {
  const pathname = new URL(path, config.origin).pathname;
  if (pathname === "/api/enroll") return method === "POST";
  if (pathname === "/api/enroll/status") return method === "GET";
  if (pathname === "/api/devices" || pathname === "/api/network/browsers" || pathname === "/api/network/server") return method === "GET";
  if (/^\/api\/devices\/[A-Za-z0-9_-]{1,64}$/.test(pathname)) return method === "DELETE";
  if (pathname === "/api/account") return method === "GET";
  if (pathname === "/api/account/key") return method === "GET";
  if (["/api/account/key/revocations", "/api/account/key/pq", "/api/account/key/forget"].includes(pathname)) return method === "POST";
  if (pathname === "/api/usage") return method === "GET" || method === "POST";
  if (pathname === "/api/account/relay") return method === "GET" || method === "POST";
  if (pathname === "/api/account/pair/requests") return method === "GET";
  if (["/api/account/pair/request", "/api/account/pair/status", "/api/account/pair/challenge", "/api/account/pair/proof", "/api/account/pair/answer", "/api/account/pair/cancel"].includes(pathname)) return method === "POST";
  return false;
}

type DashboardApiReply = { status: number; data: unknown };
async function dashboardApi(
  dash: ServerWebSocket<DashData>, session: Session, m: DashApiMsg,
): Promise<DashboardApiReply> {
  if (!dashboardApiAllowed(m.path, m.method)) return { status: 404, data: { error: "not found" } };
  const url = new URL(m.path, config.origin);
  const headers = new Headers({ origin: config.origin, "user-agent": dash.data.ua });
  const hasBody = m.body !== undefined && m.method !== "GET";
  if (hasBody) headers.set("content-type", "application/json");
  const req = new Request(url, {
    method: m.method,
    headers,
    ...(hasBody ? { body: JSON.stringify(m.body) } : {}),
  });
  const response = await handleApi({ req, url, ip: dash.data.ip, session });
  if (response.status === 429 || response.status === 403 || response.status >= 500 || response.status === 401)
    slog("http", { method: `WS ${m.method}`, path: url.pathname, status: response.status, ip: dash.data.ip });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

/** A daemon from before 0.5.15, by its secret. */
function byLegacySecret(req: Request): Known | null {
  const d = legacyDevice(req), root = d && rootOf(d.owner_id);
  return d && root && !(d.idpk && isRevoked(root, d.idpk)) ? { owner: d.owner_id, root, id: d.id, idpk: d.idpk, name: d.name, member: true } : null;
}

// ---------- install script ----------
const PLATFORMS = {
  "windows-x64": "doroko-daemon-windows-x64.exe",
  "linux-x64": "doroko-daemon-linux-x64",
  "linux-arm64": "doroko-daemon-linux-arm64",
  "linux-x64-musl": "doroko-daemon-linux-x64-musl",
  "linux-arm64-musl": "doroko-daemon-linux-arm64-musl",
  "darwin-x64": "doroko-daemon-darwin-x64",
  "darwin-arm64": "doroko-daemon-darwin-arm64",
} as const;
type Platform = keyof typeof PLATFORMS;
// Binaries are hashed and signature-checked once at startup (restart the server after rebuilding/signing the daemon).
const hashes = new Map<Platform, string>();
const sizes = new Map<Platform, number>(), packed = new Map<Platform, number>();
const buildDir = join(config.distDir, "daemon"), plainBuild = plainBuilds(buildDir, join(config.dataDir, "dl-cache"));
for (const [p, f] of Object.entries(PLATFORMS) as [Platform, string][]) {
  if (hasBuild(buildDir, f)) { const buf = readBuild(buildDir, f), gz = packedSize(buildDir, f); if (gz) packed.set(p, gz); hashes.set(p, new Bun.CryptoHasher("sha256").update(buf).digest("hex")); sizes.set(p, buf.length); }
}
// Trusted Ed25519 release public keys: explicit DOROKO_RELEASE_PUBKEYS overrides defaults;
// in single-server Frontrunner deploys setting only DOROKO_RELEASE_PRIVATE_KEY derives the public key here for verification/installers.
const pubKeys: ReleasePublicKey[] = (() => {
  if (!process.env.DOROKO_RELEASE_PUBKEYS && process.env.DOROKO_RELEASE_PRIVATE_KEY) {
    const clean = process.env.DOROKO_RELEASE_PRIVATE_KEY.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(clean)) {
      const sk = Uint8Array.from(clean.match(/.{2}/g)!, (h) => parseInt(h, 16));
      const pubHex = Buffer.from(ed25519.getPublicKey(sk)).toString("hex");
      return [{ id: process.env.DOROKO_RELEASE_KEY_ID?.trim() || "doroko-prod-1", pubHex }];
    }
  }
  return trustedReleaseKeys();
})();
const allowUnsigned = process.env.DOROKO_ALLOW_UNSIGNED_RELEASES === "1";
const requireSignedDaemons = !allowUnsigned && process.env.DOROKO_ALLOW_UNSIGNED_DAEMONS !== "1";
let signedRelease: SignedRelease | null = null;
const sigFile = join(config.distDir, "daemon", "manifest.sig.json");
if (hashes.size > 0 && existsSync(sigFile)) {
  try {
    const rawSig = JSON.parse(readFileSync(sigFile, "utf8")) as SignedRelease;
    const m = verifySignedRelease(rawSig, { keys: pubKeys });
    for (const [p, asset] of Object.entries(m.platforms)) {
      if (hashes.get(p as Platform) !== asset.sha256 || sizes.get(p as Platform) !== asset.size) {
        throw new Error(`signed manifest disagrees with binary ${p}`);
      }
    }
    signedRelease = rawSig;
  } catch (e) {
    console.error(`ERROR: release signature verification failed: ${e instanceof Error ? e.message : e}`);
    slog("release_signature_invalid", { error: e instanceof Error ? e.message : String(e) });
  }
}
/** Devices too old for a browser to reach (before DIRECT_UPDATE_PROTOCOL): turned away, and shown for as long as they keep asking. */
const refused = new Map<string, { at: number; known: Known; about: About }>();
const turnedAway = (dev: string) => !conns.has(dev) && Date.now() - (refused.get(dev)?.at ?? 0) < 150_000;
setInterval(() => { for (const dev of refused.keys()) if (!turnedAway(dev)) refused.delete(dev); }, 60_000).unref();

const releaseAllowed = () => Boolean(signedRelease) || (allowUnsigned && hashes.size > 0);
if (hashes.size === 0) console.warn("warning: no daemon builds in dist/daemon - run `bun run build:daemon`");
else if (!signedRelease && !allowUnsigned) console.error("warning: daemon binaries lack a valid manifest.sig.json — /dl downloads are disabled until signed");

const pubKeyLines = pubKeys.filter((k) => !k.revoked).map((k) => `${k.id} ${k.pubHex}`).join("\n");
const primaryFp = pubKeys[0] ? await keyFingerprint(pubKeys[0].pubHex) : "";
const tpl = (n: string) => readFileSync(join(import.meta.dir, "..", "scripts", n), "utf8");
const scripts = {
  "install.ps1": () => releaseAllowed() && hashes.has("windows-x64")
    ? tpl("install.ps1")
        .replace("{{SERVER}}", config.origin)
        .replace("{{SHA256}}", hashes.get("windows-x64")!)
        .replace("{{PUBKEYS}}", pubKeys.filter((k) => !k.revoked).map((k) => `${k.id}:${k.pubHex}`).join(";"))
        .replace("{{RELEASE_FINGERPRINT}}", primaryFp)
    : null,
  "install.sh": () => releaseAllowed() && hashes.size
    ? tpl("install.sh")
        .replace("{{SERVER}}", config.origin)
        .replace("{{HASHES}}", [...hashes].map(([p, h]) => `${p} ${h}`).join("\n"))
        .replace("{{PUBKEYS}}", pubKeyLines)
        .replace("{{RELEASE_FINGERPRINT}}", primaryFp)
    : null,
} as const;

// ---------- routes ----------
type Ctx = { req: Request; url: URL; ip: string; session?: Session };
async function handleApi(c: Ctx): Promise<Response> {
  const { req, url, ip } = c;
  const path = url.pathname;
  const method = req.method;


  if (path.startsWith("/api/identity/")) return identity(req, path, ip);

  // What a device signs when it is not connected: it is being added, or `doroko update` asks for approval
  if (path === "/api/device/challenge" && method === "GET") {
    if (!hit(`devchallenge:${ip}`, 120, 60_000) ) return err(429, "slow down");
    const nonce = newChallenge();
    return nonce ? json({ nonce }) : err(429, "slow down");
  }
  // A new device joins with the id and key it made itself, using the one-time token from the install command. That lets it connect so a trusted
  // browser can authorize it; until its account's root signed for it, it can do nothing else.
  if (path === "/api/enroll/redeem" && method === "POST") {
    if (!hit(`redeem:${ip}`, config.redeemLimit, 15 * 60_000)) return err(429, "too many attempts");
    const b = await readJson(req), proof = parseDeviceProof(b?.device);
    if (typeof b?.token !== "string" || b.token.length > 100 || !validName(b.name) || !proof) return err(400, "invalid request");
    if (!takeChallenge(b.nonce)) return err(401, "invalid or expired challenge");
    const r = joinAccount(b.token, b.name, proof, b.nonce, url.host, (owner, id) => conns.get(at(owner, id))?.data.known?.idpk);
    if (r === "taken" || r === "revoked") return json({ [r]: true });
    if (!r) return err(401, "invalid or expired token");
    sawActivity(r.owner, r.member ? "device_reenrolled" : "device_enrolled", ip);
    return json({ ok: true, member: r.member });
  }

  // Lets a daemon from before 0.5.15 ask "does the server still recognise me?" (a failed WebSocket upgrade can't say why it failed).
  if (path === "/api/device/whoami" && method === "GET") {
    if (!peek(`devauth:${ip}`, 20, 15 * 60_000)) return err(429, "too many attempts");
    if (!byLegacySecret(req)) { hit(`devauth:${ip}`, 20, 15 * 60_000); return err(401, "unknown or removed device"); }
    return json({ ok: true });
  }

  // Keep the response readable by older daemons so they can upgrade after approval.
  if (path === "/api/device/release" && method === "GET") {
    if (!peek(`devauth:${ip}`, 20, 15 * 60_000) || !hit(`release:${ip}`, 60, 60_000)) return err(429, "too many attempts");
    // The release is public (/release.sig.json) and a device installs nothing without its owner's signed approval. Older daemons sign in for it as they always did.
    const protocol = Number(req.headers.get("x-doroko-protocol")), old = !req.headers.has("authorization") && protocol >= SIGNED_DEVICES ? null : byLegacySecret(req);
    if (!old && !(protocol >= SIGNED_DEVICES && !req.headers.has("authorization"))) { hit(`devauth:${ip}`, 20, 15 * 60_000); return err(401, "unauthorized"); }
    if (!releaseAllowed()) return err(503, "no signed release is currently available on this server");
    // Updaters from before protocol 28 install whatever this answers, without asking their owner: they get nothing.
    if (old && (!Number.isSafeInteger(protocol) || protocol < 28)) return err(403, "This daemon is too old to update. Run doroko uninstall on the device, then add it again from the dashboard.");
    const platforms: Record<string, { sha256: string; size: number }> = {};
    for (const [p, h] of hashes) platforms[p] = { sha256: h, size: sizes.get(p) ?? 0 };
    return json({ version: DAEMON_VERSION, protocol: PROTOCOL_VERSION, minDaemonProtocol: config.minDaemonProtocol, platforms, ...(packed.size ? { packed: Object.fromEntries(packed) } : {}), ...(signedRelease ? { signed: signedRelease } : {}) });
  }

  // `doroko update` from before 0.5.19 asked for approval here. Browsers and devices settle that between themselves now.
  if (path === "/api/device/update-request" && method === "POST") return err(410, "Approve this update on the device's page in Doroko instead");

  // `doroko account recover`: the device leaves the account's recovery copy for a new browser, sealed with a code this server never sees.
  if (path === "/api/device/recovery" && method === "POST") {
    if (!peek(`devauth:${ip}`, 20, 15 * 60_000) || !hit(`recovery:${ip}`, 20, 15 * 60_000)) return err(429, "too many attempts; try again later");
    const b = await readJson(req, MAX_SEALED + 64 * 1024), proof = parseDeviceProof(b?.device);
    if (!proof || !isOffer(b.id, b.sealed)) return err(400, "invalid request");
    const known = takeChallenge(b.nonce) ? proveDevice(proof, recoverPurpose(b.id, b.sealed), b.nonce, url.host) : "unknown";
    if (typeof known === "string" || !known.member) { hit(`devauth:${ip}`, 20, 15 * 60_000); return err(401, known === "removed" ? "this device was removed from its account" : "unauthorized"); }
    return offer(keyOf(known), b.id, b.sealed) ? json({ ok: true }) : err(503, "too many recoveries are under way; try again shortly");
  }

  // A daemon from before 0.5.15 removing itself (`doroko uninstall`), with its own secret. Later ones tell the owner's other devices.
  if (path === "/api/device/self-remove" && method === "POST") {
    if (!hit(`selfrm:${ip}`, 20, 15 * 60_000)) return err(429, "too many attempts");
    const old = byLegacySecret(req);
    if (!old) return err(401, "unauthorized");
    forgetLegacyDevice(old.owner, old.id); refused.delete(keyOf(old));
    sawActivity(old.owner, "device_uninstalled", ip);
    conns.get(keyOf(old))?.close(4001, "revoked");
    return json({ ok: true });
  }

  const s = c.session ?? await authenticateRequest(req);
  if (!s) return err(401, "unauthorized");

  if (path.startsWith("/api/account/key")) {
    const r = await handleAccountKey(req, s, path, ip);
    if (r) return r;
  }
  if (path === "/api/account/relay") {
    const r = await handleRelayChoice(req, s, ip);
    if (!relayOn(s.userId)) relay.dropAccount(s.userId);
    return r;
  }
  if (path.startsWith("/api/account/pair/")) { const r = await handlePair(req, s, path, ip); if (r) return r; }
  if (path.startsWith("/api/account")) {
    const r = await handleAccount(req, s, path);
    return r ?? err(404, "not found");
  }
  if (path === "/api/usage" && (method === "GET" || method === "POST")) return handleUsage(req, s.userId, ip);
  if (path === "/api/network/browsers" && method === "GET") return json(connectedBrowsers(s.userId, s.principalId));
  if (path === "/api/network/server" && method === "GET") { // the server's own side of the network map: only this account's connections
    return json({
      version: DAEMON_VERSION, protocol: PROTOCOL_VERSION, startedAt, now: Date.now(),
      relay: { allowed: config.relay, on: relayOn(s.userId), channels: relay.channels(s.userId) },
      devices: connected(s.userId).map((c) => {
        timeWire(c);
        return { id: c.data.known!.id, since: c.data.since ?? Date.now(), ms: c.data.ms ?? null, ips: [c.data.ip] };
      }),
      browsers: browserWires(s.userId),
    });
  }
  // Only the devices that are here now: connected, or waiting to be updated. Which others there are the devices know.
  if (path === "/api/devices" && method === "GET") {
    const row = (k: Known, about: Partial<About>, old: boolean) => ({ id: k.id, name: k.name, ...about, ...(k.idpk ? { pk: k.idpk } : {}), online: !old, member: k.member, ...(old ? { refused: true } : {}) });
    const mine = connected(s.userId).map((c) => row(c.data.known!, c.data.about ?? {}, !!c.data.limited));
    for (const r of refused.values()) if (r.known.owner === s.userId && turnedAway(keyOf(r.known))) mine.push(row(r.known, r.about, true));
    if (new URL(req.url).searchParams.has("here")) return json({ latest: DAEMON_VERSION, protocol: PROTOCOL_VERSION, devices: mine });
    // a tab still open from before 0.5.15 wants a plain list, until it is reloaded
    return json(mine.map(({ pk, ...d }) => ({ os: "", arch: "", version: "", ...d, created_at: 0, last_seen: d.online ? Date.now() : 0, latest: DAEMON_VERSION, ...(pk ? { fingerprint: fingerprint(pk) } : {}),
      freshness: freshness(d.version || "0.0.0", DAEMON_VERSION, d.protocol || 1, PROTOCOL_VERSION), protocolAhead: (d.protocol ?? 1) > PROTOCOL_VERSION })));
  }
  if (path === "/api/enroll" && method === "POST") {
    if (!hit(`enroll:${s.userId}`, 10, 3600_000)) return err(429, "too many tokens requested");
    const { token: t, id: enrollment } = invite(s.userId);
    sawActivity(s.userId, "enroll_token_created", ip);
    const win = (await readJson(req))?.platform === "windows";
    const command = win
      ? `$env:DOROKO_TOKEN='${t}'; irm ${config.origin}/install.ps1 | iex`
      : `curl -fsSL ${config.origin}/install.sh | DOROKO_TOKEN='${t}' sh`;
    return json({ command, enrollment, expiresInSec: config.enrollTtlMs / 1000 });
  }
  if (path === "/api/enroll/status" && method === "GET") {
    const enrollment = url.searchParams.get("id") ?? "";
    if (!/^[0-9a-f]{64}$/.test(enrollment)) return err(400, "invalid enrollment");
    const i = invited(s.userId, enrollment);
    if (!i) return err(404, "This install command expired. Generate a new one.");
    const c = i.device ? conns.get(at(s.userId, i.device)) : undefined;
    return json({ device: c?.data.known ? { id: c.data.known.id, name: c.data.known.name } : null });
  }
  // A device that was never authorized, or is still from before 0.5.15, leaves here. The others leave by their account's list of removed keys.
  const del = /^\/api\/devices\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (del && method === "DELETE") {
    const key = at(s.userId, del[1]!), there = conns.get(key), guest = dismiss(s.userId, del[1]!), old = forgetLegacyDevice(s.userId, del[1]!);
    refused.delete(key);
    if (there && !there.data.known?.member) { dropDevice(there, 4001); there.close(4001, "revoked"); }
    sawActivity(s.userId, "device_removed", ip);
    return json({ ok: true, here: guest || old || !!there });
  }
  return err(404, "not found");
}

// What devices ask for (server/devicerequests.ts) reaches other devices through the same validated RPC as the dashboard.
const peers = (owner: string): Peer[] => connected(owner).filter((c) => !c.data.limited).map((c) => c.data.known!).filter((k) => k.member);
initDeviceRequests({
  call: (to, method, params, timeoutMs) => {
    const p = validateRpc(method, params);
    return p ? callDevice(at(to.owner, to.id), method, p, timeoutMs ?? RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS) : Promise.resolve({ ok: false, error: "invalid request" });
  },
  online: peers,
  relayChanged: (owner) => { if (!relayOn(owner)) relay.dropAccount(owner); },
});

const server = Bun.serve<WsData>({
  hostname: config.host,
  port: config.port,
  maxRequestBodySize: MAX_SEALED + 64 * 1024, // a recovery copy on its way to a new browser; everything else is held to less (readJson)
  async fetch(req, srv) {
    try {
      const url = new URL(req.url);
      if (url.host !== config.publicUrl.host && !config.trustProxy) return respond("bad host", 421);
      const ip = clientIp(req, srv);
      const c: Ctx = { req, url, ip };
      const path = url.pathname;

      if (path === "/ws/device") {
        if (!peek(`devauth:${ip}`, 20, 15 * 60_000)) { slog("ws_rate_limited", { ip }); return respond("too many attempts", 429); }
        let legacy: Known | undefined;
        if (req.headers.has("authorization")) { // from before 0.5.15
          const old = byLegacySecret(req);
          if (!old) { hit(`devauth:${ip}`, 20, 15 * 60_000); slog("ws_auth_failed", { ip }); return respond("unauthorized", 401); }
          legacy = old;
        } else if (!hit(`devws:${ip}`, 120, 60_000)) return respond("too many attempts", 429);
        return srv.upgrade(req, { data: { kind: "device", nonce: token(), host: url.host, ip, ...(legacy ? { legacy } : {}) } }) ? undefined : respond("upgrade failed", 400);
      }

      if (path === "/ws/dashboard") {
        if (req.headers.get("origin") !== config.origin) return respond("bad origin", 403);
        if (!peek(`dashws:${ip}`, 60, 60_000)) return respond("too many attempts", 429);
        hit(`dashws:${ip}`, 60, 60_000);
        const data: DashData = { kind: "dash", userId: "", principalId: "", root: "", challenge: token(),
          ua: (req.headers.get("user-agent") ?? "").slice(0, 200), ip };
        return srv.upgrade(req, { data }) ? undefined : respond("upgrade failed", 400);
      }

      if (path.startsWith("/api/")) {
        // Browser-originated state changes must come from our own origin.
        if (req.method !== "GET" && path !== "/api/enroll/redeem" && path !== "/api/device/self-remove" && path !== "/api/device/update-request" && path !== "/api/device/recovery" && req.headers.get("origin") !== config.origin)
          return err(403, "bad origin");
        const res = await handleApi(c);
        if ((res.status === 429 || res.status === 403 || res.status >= 500 || res.status === 401) )
          slog("http", { method: req.method, path, status: res.status, ip }); // path only: no query string, no body, no headers
        return res;
      }

      if (req.method !== "GET" && req.method !== "HEAD") return respond("method not allowed", 405);

      // the sandbox agent widgets run in (server/widgetframe.ts): its own CSP, an opaque origin, no network, framable only by the dashboard
      if (path === "/widget-frame") return respond(url.searchParams.get("visual") === "1" ? VISUAL_FRAME_HTML : WIDGET_FRAME_HTML, 200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": WIDGET_FRAME_CSP, "X-Frame-Options": "SAMEORIGIN", "Cache-Control": "no-cache" });


      if (path === "/release.sig.json") {
        if (!hit(`relsig:${ip}`, 30, 60_000)) return respond("slow down", 429);
        if (!signedRelease) return respond("no signed release available", 404);
        return json(signedRelease);
      }
      if (path === "/install.ps1" || path === "/install.sh") {
        if (!hit(`install:${ip}`, 30, 60_000)) return respond("slow down", 429);
        const s = scripts[path.slice(1) as keyof typeof scripts]();
        return s ? respond(s, 200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" })
                 : respond("signed daemon build not available", 503);
      }
      const dl = /^\/dl\/([a-z0-9-]+)(\.gz)?$/.exec(path);
      if (dl && Object.hasOwn(PLATFORMS, dl[1]!)) {
        if (!hit(`dl:${ip}`, 120, 60_000)) /* a download comes in pieces, and a slow one is asked for again */ return respond("slow down", 429);
        if (!releaseAllowed()) return respond("signed daemon build not available", 503);
        const p = dl[1] as Platform;
        if (dl[2] ? !packed.has(p) : !hashes.has(p)) return respond("not found", 404);
        const f = dl[2] ? join(buildDir, PLATFORMS[p] + ".gz") : plainBuild(PLATFORMS[p]);
        if (!existsSync(f)) return respond("not found", 404);
        return respondFile(req, f, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
      }

      const dashboard = path === "/" || path === "/index.html";
      const a = assets.get(dashboard ? "/index.html" : path);
      if (!a) return respond("not found", 404);
      return respond(a.body as unknown as BodyInit, 200, {
        "Content-Type": a.type,
        // Keep Cloudflare from injecting an inline challenge into the strict-CSP dashboard.
        ...(dashboard ? { "Permissions-Policy": dashboardPermissions, "Cache-Control": "no-store, no-transform" }
          : { "Cache-Control": path === "/sw.js" || path.endsWith(".html") ? "no-store" : "public, max-age=3600" }),
      });
    } catch (e) {
      console.error("request error", e instanceof Error ? e.message : e);
      return respond("internal error", 500);
    }
  },
  websocket: {
    maxPayloadLength: MAX_WS_BYTES,
    idleTimeout: Math.ceil((HEARTBEAT_MS * 3) / 1000) + 5,
    sendPings: true,
    pong(ws, data) { wireAnswered(ws, data); },
    open(ws) {
      if (ws.data.kind === "dash") {
        const data = ws.data;
        ws.send(JSON.stringify({ t: "challenge", nonce: data.challenge }));
        setTimeout(() => { if (!data.e2e && ws.readyState === 1) ws.close(4002, "handshake timeout"); }, 10_000);
        return;
      }
      ws.data.helloTimer = setTimeout(() => { try { ws.close(4002, "daemon verification timeout"); } catch {} }, 10_000);
      ws.send(JSON.stringify({ t: "challenge", nonce: ws.data.nonce }));
    },
    message(ws, raw) {
      if (ws.data.kind === "dash") {
        const dash = ws as ServerWebSocket<DashData>;
        const m = parseDashMsg(raw);
        if (!m) { dash.close(1008, "protocol error"); return; }
        const nonce = dash.data.challenge;
        if (nonce) {
          delete dash.data.challenge;
          if (m.t !== "e2e_open") { dash.close(1008, "signed handshake required"); return; }
          const { root, pk, sig } = m;
          const holds = verifySig(pk, socketText(config.origin, nonce, root, pk, m), sig);
          if (holds && m.revoked) noteRevocations(root, m.revoked); // first: it may be on that list itself
          const owner = !holds ? null : m.cred ? admitBrowser(root, m.cred) : authorized(root, pk);
          if (!owner) {
            dash.close(4003, "browser authorization failed");
            return;
          }
          Object.assign(dash.data, owner, { root });
          noteBrowser(dash.data.userId, dash.data.ua);
        }
        const dispatchDash = (msg: DashMsg, session: Session) => {
          if (msg.t === "terminal") {
            if (!hit(`terminal:${dash.data.principalId}`, 2400, 10_000)) { dash.close(1008, "slow down"); return; }
            dash.close(1008, "Use the direct device channel");
            return;
          }
          if (msg.t === "relay") { // its budget is by size, per account
            const { ch, to, t: _, ...body } = msg;
            relay.fromBrowser(dash, { send: (m) => sendDash(dash, m), buffered: () => dash.getBufferedAmount() }, session.userId, to, ch, body);
            return;
          }
          if (!hit(`dash:${dash.data.principalId}`, 80, 10_000)) { dash.close(1008, "slow down"); return; }
          if (msg.t === "network") { dash.data.network = msg; return; }
          if (msg.t === "rpc") {
            void dashboardRpc(session.userId, msg.dev, msg.method, msg.params).then((r) => {
              if (r.status === 429 || r.status === 403 || r.status >= 500)
                slog("http", { method: "WS", path: "/ws/dashboard", status: r.status, ip: dash.data.ip });
              if (r.status === 200) sendDash(dash, { t: "rpc_res", id: msg.id, ok: true, result: r.result });
              else sendDash(dash, { t: "rpc_res", id: msg.id, ok: false, error: r.error ?? "device error" });
            }).catch((e) => {
              console.error("dashboard rpc error", e instanceof Error ? e.message : e);
              slog("http", { method: "WS", path: "/ws/dashboard", status: 500, ip: dash.data.ip });
              sendDash(dash, { t: "rpc_res", id: msg.id, ok: false, error: "internal error" });
            });
            return;
          }
          if (msg.t === "api") {
            void dashboardApi(dash, session, msg).then((r) => {
              sendDash(dash, { t: "api_res", id: msg.id, status: r.status, data: r.data });
            }).catch((e) => {
              console.error("dashboard api error", e instanceof Error ? e.message : e);
              slog("http", { method: `WS ${msg.method}`, path: new URL(msg.path, config.origin).pathname, status: 500, ip: dash.data.ip });
              sendDash(dash, { t: "api_res", id: msg.id, status: 500, data: { error: "internal error" } });
            });
          }
        };
        if (m.t === "e2e_open") {
          if (dash.data.e2e || dash.data.e2ePending) { dash.close(1008, "unexpected e2e handshake"); return; }
          dash.data.e2ePending = true;
          void acceptKeyExchange(m).then(({ answer, session: pq }) => {
            if (ws.readyState !== 1) return;
            if (!dashboardPrincipal(dash)) { dash.close(4003, "browser revoked"); return; }
            openDash(dash);
            dash.data.e2e = pq;
            dash.data.e2ePending = false;
            sendDash(dash, { t: "e2e_open", ...answer });
          }).catch(() => { dash.data.e2ePending = false; try { dash.close(1008, "e2e handshake error"); } catch {} });
          return;
        }
        if (m.t === "e2e") {
          const pq = dash.data.e2e;
          if (!pq || dash.data.e2ePending) { dash.close(1008, "e2e session not opened"); return; }
          const step = async () => {
            try {
              const innerRaw = await pq.decrypt<unknown>("c", m);
              const inner = parseDashMsg(JSON.stringify(innerRaw));
              if (!inner || inner.t === "e2e" || inner.t === "e2e_open") { dash.close(1008, "invalid e2e payload"); return; }
              const fresh = dashboardPrincipal(dash);
              if (!fresh) { dash.close(4003, "session ended"); return; }
              dispatchDash(inner, fresh);
            } catch {
              try { dash.close(1008, "bad e2e message"); } catch {}
            }
          };
          dash.data.rx = (dash.data.rx ?? Promise.resolve()).then(step, step);
          return;
        }
        dash.close(1008, "encrypted dashboard frame required");
        return;
      }
      const m = parseDeviceMsg(raw);
      if (!m) return ws.close(1008, "protocol error");
      if (m.t !== "hello" && !ws.data.verified) return ws.close(4002, "daemon verification required");
      if (m.t === "rpc_res") {
        const p = pending.get(m.id);
        if (!p || !ws.data.known || p.device !== keyOf(ws.data.known)) return; // a device can only answer its own requests
        clearTimeout(p.timer); pending.delete(m.id);
        p.resolve(m.ok ? { ok: true, result: m.result } : { ok: false, error: m.error ?? "error" });
        return;
      }
      if (m.t === "req") { // allowlisted (server/devicerequests.ts)
        const k = ws.data.known!;
        if (!k.member || ws.data.limited) { ws.send(JSON.stringify({ t: "res", id: m.id, ok: false, error: k.member ? "this device must update first" : "this device is not authorized yet" })); return; }
        if (!hit(`devreq:${keyOf(k)}`, 120, 60_000)) { ws.send(JSON.stringify({ t: "res", id: m.id, ok: false, error: "slow down" })); return; }
        void deviceRequest(k, m.method, m.params).then(
          (result) => { try { ws.send(JSON.stringify({ t: "res", id: m.id, ok: true, result })); } catch {} },
          (e) => { try { ws.send(JSON.stringify({ t: "res", id: m.id, ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) })); } catch {} });
        return;
      }
      if (m.t === "relay") { const { ch, to, t: _, ...body } = m, k = ws.data.known!; if (k.member && !(to && (ws.data.limited || conns.get(at(k.owner, to))?.data.limited))) relay.fromDevice(ws.data.known!.owner, ws.data.known!.id, to, ch, body); return; }
      if (m.t === "hello") {
        const about = { os: m.os, arch: m.arch, version: m.version, protocol: m.protocol };
        if (ws.data.verified && !hit(`rehello:${keyOf(ws.data.known!)}`, 30, 60_000)) return;
        const old = ws.data.legacy;
        // with a secret but no credential: from before 0.5.15 and never authorized, so no more than a guest
        let who = m.auth ? proveDevice(m.auth, "connect", ws.data.nonce, ws.data.host) : old ? { ...old, idpk: m.idpk ?? old.idpk, member: m.protocol < SIGNED_DEVICES } : "unknown" as const;
        if (typeof who !== "string" && who.member && m.auth) { if (m.pqRoot) notePqRoot(who.root, m.pqRoot); if (m.revoked) noteRevocations(who.root, m.revoked); } // this server only knows what they tell it
        if (typeof who !== "string" && who.idpk && isRevoked(who.root, who.idpk)) who = "removed";
        if (who === "removed") { slog("device_removed_refused", { ip: ws.data.ip }); return ws.close(4001, "revoked"); }
        if (who === "unknown") { hit(`devauth:${ws.data.ip}`, 20, 15 * 60_000); slog("ws_auth_failed", { ip: ws.data.ip }); return ws.close(4003, "unknown device"); }
        if (ws.data.verified && keyOf(who) !== keyOf(ws.data.known!)) return ws.close(1008, "protocol error");
        const there = conns.get(keyOf(who));
        if (!who.member && there && there.data.known?.idpk !== who.idpk) return ws.close(4003, "unknown device"); // a guest takes nobody's place
        if (ws.data.helloTimer) { clearTimeout(ws.data.helloTimer); ws.data.helloTimer = undefined; }
        // Too old or not properly signed: it stays connected, but only for its owner's browser to approve its update, on their own channel.
        let limited: string | undefined;
        if (!protocolOk(m.protocol, config.minDaemonProtocol)) {
          limited = `the server requires a newer daemon (protocol ${config.minDaemonProtocol}+, this one is ${m.protocol})`;
          if (m.protocol < DIRECT_UPDATE_PROTOCOL) { // no browser of today can talk to it either
            refused.set(keyOf(who), { at: Date.now(), known: who, about });
            ws.send(JSON.stringify({ t: "incompatible", minProtocol: config.minDaemonProtocol, latest: DAEMON_VERSION, reason: "this daemon is too old to update. Run doroko uninstall, then add this device again from the dashboard" }));
            return ws.close(4002, "daemon too old");
          }
        }
        if (requireSignedDaemons) {
          const rejectReason = verifyConnectingDaemon({
            version: m.version, protocol: m.protocol, os: m.os, arch: m.arch,
            exeSha256: m.exeSha256, signed: m.signed, serverRelease: signedRelease, keys: pubKeys,
          });
          if (rejectReason) {
            slog("daemon_unsigned_rejected", { device: who.id, version: m.version, protocol: m.protocol, os: m.os, arch: m.arch, ip: ws.data.ip, reason: rejectReason });
            limited = rejectReason;
          }
        }
        const fresh = !ws.data.verified;
        activateDevice(ws as ServerWebSocket<DeviceData>, who, about, limited?.slice(0, 200));
        if (fresh) sawDevice(who.owner, who.id, ws.data.ip, m);
      }
    },
    close(ws, code) {
      if (ws.data.kind === "dash") {
        relay.dropBrowser(ws);
        closeDash(ws as ServerWebSocket<DashData>);
        return;
      }
      if (ws.data.helloTimer) { clearTimeout(ws.data.helloTimer); ws.data.helloTimer = undefined; }
      dropDevice(ws as ServerWebSocket<DeviceData>, code);
    },
  },
});
console.log(`doroko server listening on http://${server.hostname}:${server.port} (public: ${config.origin})`);
setInterval(() => { try { revalidate(); } catch {} }, 20_000).unref();
slog("start", { version: DAEMON_VERSION, protocol: PROTOCOL_VERSION, minDaemonProtocol: config.minDaemonProtocol, daemonBuilds: [...hashes.keys()].join(","), web: assets.size > 0 });
