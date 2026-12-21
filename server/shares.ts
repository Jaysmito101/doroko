import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { db } from "./db.ts";
import { config } from "./config.ts";
import { sha256, token } from "./crypto.ts";
import { audit } from "./audit.ts";
import { err, json, readJson, respond } from "./http.ts";
import { hit } from "./ratelimit.ts";
import { open, seal } from "./secrets.ts";
import type { Session } from "./auth.ts";

/**
 * Public links to patch report images and report view trackers. Images are copied to the server, so they keep working
 * while the device is off. Anyone with a link can view it until it expires or you revoke it; each request is logged (time, IP,
 * user agent, referrer) where only you can see it (Shared assets). Tokens are stored hashed for lookup and encrypted to show
 * them to you again, never in plain.
 */
db.run(`CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_sealed TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES account_keys(user_id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  source TEXT NOT NULL,
  label TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'image',
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  base_branch TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  views INTEGER NOT NULL DEFAULT 0,
  pixel_views INTEGER NOT NULL DEFAULT 0,
  direct_views INTEGER NOT NULL DEFAULT 0,
  last_view INTEGER NOT NULL DEFAULT 0
)`);
const shareColumns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(shares)").all().map((column) => column.name));
const hadPixelViews = shareColumns.has("pixel_views");
for (const [name, declaration] of [["kind", "TEXT NOT NULL DEFAULT 'image'"], ["workspace_id", "TEXT NOT NULL DEFAULT ''"], ["base_branch", "TEXT NOT NULL DEFAULT ''"], ["branch", "TEXT NOT NULL DEFAULT ''"], ["pixel_views", "INTEGER NOT NULL DEFAULT 0"], ["direct_views", "INTEGER NOT NULL DEFAULT 0"]] as const) {
  if (!shareColumns.has(name)) db.run(`ALTER TABLE shares ADD COLUMN ${name} ${declaration}`);
}
if (!hadPixelViews) db.run("UPDATE shares SET pixel_views = views WHERE kind = 'tracker'");
db.run("CREATE INDEX IF NOT EXISTS shares_user ON shares (user_id, created_at)");
db.run(`CREATE TABLE IF NOT EXISTS share_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL, ip TEXT NOT NULL, ua TEXT NOT NULL, referer TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '', country_code TEXT NOT NULL DEFAULT '',
  location_status TEXT NOT NULL DEFAULT 'pending', channel TEXT NOT NULL DEFAULT 'image'
)`);
const shareViewColumns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(share_views)").all().map((column) => column.name));
for (const [name, declaration] of [["city", "TEXT NOT NULL DEFAULT ''"], ["region", "TEXT NOT NULL DEFAULT ''"], ["country", "TEXT NOT NULL DEFAULT ''"], ["country_code", "TEXT NOT NULL DEFAULT ''"], ["location_status", "TEXT NOT NULL DEFAULT 'pending'"], ["channel", "TEXT NOT NULL DEFAULT 'image'"]] as const) {
  if (!shareViewColumns.has(name)) db.run(`ALTER TABLE share_views ADD COLUMN ${name} ${declaration}`);
}
db.run("UPDATE share_views SET channel = 'pixel' WHERE channel = 'image' AND share_id IN (SELECT id FROM shares WHERE kind = 'tracker')");
db.run("CREATE INDEX IF NOT EXISTS share_views_share ON share_views (share_id, id)");
db.run(`CREATE TABLE IF NOT EXISTS share_ip_locations (
  ip TEXT PRIMARY KEY, city TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '',
  country_code TEXT NOT NULL DEFAULT '', success INTEGER NOT NULL, updated_at INTEGER NOT NULL
)`);
db.run(`CREATE TABLE IF NOT EXISTS share_geo_daily (
  day TEXT PRIMARY KEY, requests INTEGER NOT NULL
)`);

const MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"]);
const TRACKER_GIF = Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64");
const MAX_BYTES = 2 * 1024 * 1024, MAX_USER_BYTES = 200 * 1024 * 1024, MAX_ACTIVE = 1000, KEEP_VIEWS = 2000;
const DAYS = new Set([1, 7, 30, 90, 365]);
const HEX16 = /^[0-9a-f]{16}$/;
const clean = (s: string, max: number) => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);
const safeName = (s: string) => clean(s, 100).replace(/[^A-Za-z0-9._ -]+/g, "_").replace(/^[.\s]+/, "") || "image";
type Location = { city: string; region: string; country: string; countryCode: string };
type CachedLocation = Location & { success: number; updated_at: number };
type LoggedView = { ts: number; ip: string; ua: string; referer: string; city: string; region: string; country: string; country_code: string; location_status: string; channel: string };
const geoPending = new Set<string>();
const geoQueue: string[] = [];
let geoRunning = false;
const GEO_CACHE_MS = 30 * 86_400_000, GEO_FAILURE_CACHE_MS = 12 * 3600_000, GEO_DAILY_LIMIT = 900;

function publicIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const [a, b, c] = ip.split(".").map(Number);
    return a !== undefined && b !== undefined && c !== undefined
      && a !== 0 && a !== 10 && a !== 127 && a < 224
      && !(a === 169 && b === 254) && !(a === 172 && b! >= 16 && b <= 31)
      && !(a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2)))
      && !(a === 100 && b! >= 64 && b <= 127)
      && !(a === 198 && (b === 18 || b === 19 || b === 51))
      && !(a === 203 && b === 0 && c === 113);
  }
  if (family !== 6) return false;
  const normalized = ip.toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(normalized)?.[1];
  if (mapped) return publicIp(mapped);
  return normalized !== "::" && normalized !== "::1" && !/^f[cd]/.test(normalized)
    && !/^fe[89ab]/.test(normalized) && !/^ff/.test(normalized) && !/^2001:db8:/.test(normalized);
}

function cachedLocation(ip: string): CachedLocation | null {
  return db.query<CachedLocation, [string]>("SELECT * FROM share_ip_locations WHERE ip = ?").get(ip) ?? null;
}

function saveLocation(ip: string, location: Location | null) {
  const now = Date.now();
  db.query(`INSERT INTO share_ip_locations (ip, city, region, country, country_code, success, updated_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(ip) DO UPDATE SET city=excluded.city, region=excluded.region, country=excluded.country, country_code=excluded.country_code, success=excluded.success, updated_at=excluded.updated_at`)
    .run(ip, location?.city ?? "", location?.region ?? "", location?.country ?? "", location?.countryCode ?? "", location ? 1 : 0, now);
  db.query(`UPDATE share_views SET city=?, region=?, country=?, country_code=?, location_status=? WHERE ip=? AND location_status='pending'`)
    .run(location?.city ?? "", location?.region ?? "", location?.country ?? "", location?.countryCode ?? "", location ? "ready" : "unavailable", ip);
}

function canLookupGeoToday(): boolean {
  const day = new Date().toISOString().slice(0, 10);
  return db.transaction(() => {
    const result = db.query(`INSERT INTO share_geo_daily (day, requests) VALUES (?,1)
      ON CONFLICT(day) DO UPDATE SET requests=requests+1 WHERE requests < ?`).run(day, GEO_DAILY_LIMIT);
    return result.changes === 1;
  })();
}

async function lookupLocation(ip: string): Promise<Location | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const url = `https://ipwho.is/${encodeURIComponent(ip)}?fields=success,city,region,country,country_code`;
    const response = await fetch(url, { signal: controller.signal, headers: { accept: "application/json" } });
    if (!response.ok) return null;
    const data = await response.json() as { success?: unknown; city?: unknown; region?: unknown; country?: unknown; country_code?: unknown };
    if (data.success !== true) return null;
    const value = (field: unknown) => typeof field === "string" ? clean(field, 100) : "";
    const location = { city: value(data.city), region: value(data.region), country: value(data.country), countryCode: value(data.country_code) };
    return location.city || location.region || location.country ? location : null;
  } catch { return null; }
  finally { clearTimeout(timeout); }
}

async function drainGeoQueue() {
  if (geoRunning) return;
  geoRunning = true;
  try {
    while (geoQueue.length) {
      const ip = geoQueue.shift()!;
      try {
        if (!canLookupGeoToday()) { saveLocation(ip, null); continue; }
        saveLocation(ip, await lookupLocation(ip));
      } catch { try { saveLocation(ip, null); } catch {} }
      finally { geoPending.delete(ip); }
    }
  } finally {
    geoRunning = false;
    if (geoQueue.length) void drainGeoQueue();
  }
}

function queueGeoLookup(ip: string) {
  if (!config.ipGeolocation || !publicIp(ip)) {
    db.query("UPDATE share_views SET location_status='unavailable' WHERE ip=? AND location_status='pending'").run(ip);
    return;
  }
  const cached = cachedLocation(ip);
  if (cached) {
    const age = Date.now() - cached.updated_at;
    const fresh = age < (cached.success ? GEO_CACHE_MS : GEO_FAILURE_CACHE_MS);
    if (cached.success) {
      db.query("UPDATE share_views SET city=?, region=?, country=?, country_code=?, location_status='ready' WHERE ip=? AND location_status='pending'")
        .run(cached.city, cached.region, cached.country, cached.countryCode, ip);
      if (fresh) return;
    } else if (fresh) {
      db.query("UPDATE share_views SET location_status='unavailable' WHERE ip=? AND location_status='pending'").run(ip);
      return;
    }
  }
  if (geoPending.has(ip)) return;
  geoPending.add(ip);
  geoQueue.push(ip);
  void drainGeoQueue();
}
export const shareUrl = (tok: string, name: string) => `${config.origin}/s/${tok}/${encodeURIComponent(safeName(name))}`;
const trackedOpenUrl = (tok: string) => `${config.origin}/r/${tok}`;

/**
 * The image to share, uploaded by the owner's browser in pieces (it reads it from the device over its direct encrypted channel): the server
 * never fetches anything from a device, and gets only what is being made public. Kept in memory until the link is made.
 */
const uploads = new Map<string, { userId: string; total: number; parts: Map<number, string>; chars: number; at: number }>();
const UPLOAD_CHARS = Math.ceil(MAX_BYTES * 4 / 3) + 16, UPLOAD_MS = 10 * 60_000;
function uploadPart(userId: string, b: any): Response {
  const now = Date.now();
  for (const [k, u] of uploads) if (now - u.at > UPLOAD_MS) uploads.delete(k);
  if (typeof b?.upload !== "string" || !HEX16.test(b.upload) || !Number.isInteger(b.seq) || !Number.isInteger(b.total) || b.total < 1 || b.total > 64 || b.seq < 0 || b.seq >= b.total
    || typeof b.data !== "string" || !b.data || b.data.length > 200_000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b.data)) return err(400, "invalid request");
  let u = uploads.get(b.upload);
  if (!u) { if ([...uploads.values()].filter((x) => x.userId === userId).length >= 4) return err(429, "too many uploads at once"); u = { userId, total: b.total, parts: new Map(), chars: 0, at: now }; uploads.set(b.upload, u); }
  if (u.userId !== userId || u.total !== b.total || u.parts.has(b.seq)) return err(400, "invalid request");
  u.chars += b.data.length;
  if (u.chars > UPLOAD_CHARS) { uploads.delete(b.upload); return err(413, "image is too large to share"); }
  u.parts.set(b.seq, b.data);
  return json({ ok: true, done: u.parts.size === u.total });
}
function takeUpload(userId: string, id: unknown): string | null {
  if (typeof id !== "string") return null;
  const u = uploads.get(id);
  if (!u || u.userId !== userId || u.parts.size !== u.total) return null;
  uploads.delete(id);
  let data = ""; for (let i = 0; i < u.total; i++) data += u.parts.get(i)!;
  return data;
}
type Row = { id: string; token_sealed: string; label: string; name: string; kind: string; mime: string; size: number; created_at: number; expires_at: number; revoked: number; views: number; pixel_views: number; direct_views: number; last_view: number; device_id: string; source: string; workspace_id: string; base_branch: string; branch: string };

function view(r: Row, withLog = 5) {
  const logRows = db.query<LoggedView, [string, number]>(
    "SELECT ts, ip, ua, referer, city, region, country, country_code, location_status, channel FROM share_views WHERE share_id = ? ORDER BY id DESC LIMIT ?").all(r.id, withLog);
  const log = logRows.map((item) => {
    if (item.location_status === "pending") queueGeoLookup(item.ip);
    return { ts: item.ts, ip: item.ip, ua: item.ua, referer: item.referer, city: item.city, region: item.region, country: item.country, channel: item.channel,
      countryCode: item.country_code, locationStatus: item.location_status };
  });
  const active = !r.revoked && r.expires_at > Date.now();
  const [, taskId = "", proposalId = "", revisionText = ""] = r.source.split("/");
  const revision = Number(revisionText);
  const kind = r.kind ?? "image";
  return { id: r.id, url: active ? shareUrl(open(r.token_sealed), r.name) : "", directUrl: active && kind === "tracker" ? trackedOpenUrl(open(r.token_sealed)) : "",
    label: r.label, name: r.name, kind, mime: r.mime, size: r.size, createdAt: r.created_at,
    expiresAt: r.expires_at, revoked: !!r.revoked, active, views: r.views, pixelViews: r.pixel_views ?? 0, directViews: r.direct_views ?? 0, lastView: r.last_view, log,
    deviceId: r.device_id, workspaceId: r.workspace_id, taskId, proposalId, revision: Number.isInteger(revision) ? revision : 0,
    baseBranch: r.base_branch, branch: r.branch };
}

/** The owner can preview a saved image without creating a public view-log entry. */
function servePreview(id: string, userId: string): Response {
  const r = db.query<{ mime: string; bytes: Uint8Array; name: string }, [string, string, number]>(
    "SELECT mime, bytes, name FROM shares WHERE id = ? AND user_id = ? AND revoked = 0 AND expires_at > ?").get(id, userId, Date.now());
  if (!r || !MIME.has(r.mime) || !r.bytes?.length) return err(404, "not found");
  return new Response(r.bytes as unknown as BodyInit, { headers: {
    "Content-Type": r.mime,
    "Content-Disposition": `inline; filename="${r.name.replace(/"/g, "")}"`,
    "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "same-origin",
    "Cache-Control": "no-store, private",
    "X-Robots-Tag": "noindex, nofollow",
  } });
}

/** /api/shares…: create (or reuse) a link, list them with their views, see one link's whole log, revoke. */
export async function handleShares(req: Request, s: Session, path: string, ip: string): Promise<Response | null> {
  const method = req.method;
  const preview = /^\/api\/shares\/([0-9a-f]{16})\/image$/.exec(path);
  if (preview && (method === "GET" || method === "HEAD")) {
    const response = servePreview(preview[1]!, s.userId);
    if (method === "HEAD" && response.status === 200) return new Response(null, { status: response.status, headers: response.headers });
    return response;
  }
  if (path === "/api/shares" && method === "GET") {
    const rows = db.query<Row, [string]>("SELECT * FROM shares WHERE user_id = ? ORDER BY created_at DESC LIMIT 500").all(s.userId);
    return json(rows.map((r) => view(r, 0)));
  }
  const one = /^\/api\/shares\/([0-9a-f]{16})$/.exec(path);
  if (one && method === "GET") {
    const r = db.query<Row, [string, string]>("SELECT * FROM shares WHERE id = ? AND user_id = ?").get(one[1]!, s.userId);
    return r ? json(view(r, 500)) : err(404, "not found");
  }
  if (method !== "POST") return null;
  const b = await readJson(req);

  if (path === "/api/shares/tracker") {
    if (!hit(`share:create:${s.userId}`, 120, 3600_000)) return err(429, "too many links made; try again later");
    const { dev, workspace, task, proposal, revision, label, baseBranch, branch, days } = b ?? {};
    if (typeof dev !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(dev) || typeof task !== "string" || !HEX16.test(task)
      || typeof proposal !== "string" || !HEX16.test(proposal) || !Number.isInteger(revision) || revision < 1 || revision > 20
      || typeof label !== "string" || !DAYS.has(days)
      || (workspace !== undefined && (typeof workspace !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(workspace)))
      || (baseBranch !== undefined && (typeof baseBranch !== "string" || baseBranch.length > 255))
      || (branch !== undefined && (typeof branch !== "string" || branch.length > 255))) return err(400, "invalid request");
    const owned = db.query<{ id: string }, [string, string]>("SELECT id FROM devices WHERE id = ? AND owner_id = ?").get(dev, s.userId);
    if (!owned) return err(404, "not found");
    const now = Date.now(), counts = db.query<{ n: number; bytes: number }, [string, number]>(
      "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM shares WHERE user_id = ? AND revoked = 0 AND expires_at > ?").get(s.userId, now)!;
    if (counts.n >= MAX_ACTIVE) return err(409, `you have ${MAX_ACTIVE} active shared links; revoke some first`);
    if (counts.bytes + TRACKER_GIF.length > MAX_USER_BYTES) return err(409, "shared assets use all the space allowed; revoke some first");
    const tok = token(24), shareId = randomBytes(8).toString("hex"), safe = "report-views.gif";
    const source = `${dev}/${task}/${proposal}/${revision}/tracker/${shareId}`;
    db.query(`INSERT INTO shares (id, token_hash, token_sealed, user_id, device_id, source, label, name, kind, mime, size, bytes, workspace_id, base_branch, branch, created_at, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(shareId, sha256(tok), seal(tok), s.userId, dev, source, clean(label, 160), safe, "tracker", "image/gif", TRACKER_GIF.length, TRACKER_GIF,
        typeof workspace === "string" ? workspace : "", clean(typeof baseBranch === "string" ? baseBranch : "", 255), clean(typeof branch === "string" ? branch : "", 255), now, now + days * 86_400_000);
    audit(s.userId, "share_created", `report view tracker for ${clean(label, 80)} (${days} day${days === 1 ? "" : "s"})`, ip);
    return json(view(db.query<Row, [string]>("SELECT * FROM shares WHERE id = ?").get(shareId)!, 0));
  }

  if (path === "/api/shares/upload") return uploadPart(s.userId, b);
  if (path === "/api/shares") {
    if (!hit(`share:create:${s.userId}`, 120, 3600_000)) return err(429, "too many links made; try again later");
    const { dev, workspace, task, proposal, revision, attachment, label, name, baseBranch, branch, days } = b ?? {};
    if (typeof dev !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(dev) || typeof task !== "string" || !HEX16.test(task) || typeof proposal !== "string" || !HEX16.test(proposal)
      || !Number.isInteger(revision) || revision < 1 || revision > 20 || typeof attachment !== "string" || !HEX16.test(attachment)
      || typeof label !== "string" || !DAYS.has(days)
      || (workspace !== undefined && (typeof workspace !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(workspace)))
      || (baseBranch !== undefined && (typeof baseBranch !== "string" || baseBranch.length > 255))
      || (branch !== undefined && (typeof branch !== "string" || branch.length > 255))) return err(400, "invalid request");
    const workspaceId = typeof workspace === "string" ? workspace : "";
    const baseBranchName = clean(typeof baseBranch === "string" ? baseBranch : "", 255);
    const approvedBranch = clean(typeof branch === "string" ? branch : "", 255);
    const owned = db.query<{ id: string }, [string, string]>("SELECT id FROM devices WHERE id = ? AND owner_id = ?").get(dev, s.userId);
    if (!owned) return err(404, "not found");
    const source = `${dev}/${task}/${proposal}/${revision}/${attachment}`, now = Date.now();
    const existing = db.query<Row, [string, string, number]>("SELECT * FROM shares WHERE user_id = ? AND source = ? AND revoked = 0 AND expires_at > ? ORDER BY created_at DESC LIMIT 1").get(s.userId, source, now + 86_400_000);
    if (existing) {
      if (workspaceId || baseBranchName || approvedBranch) {
        db.query("UPDATE shares SET workspace_id = COALESCE(NULLIF(?,''), workspace_id), base_branch = COALESCE(NULLIF(?,''), base_branch), branch = COALESCE(NULLIF(?,''), branch) WHERE id = ?")
          .run(workspaceId, baseBranchName, approvedBranch, existing.id);
      }
      const refreshed = db.query<Row, [string]>("SELECT * FROM shares WHERE id = ?").get(existing.id)!;
      return json(view(refreshed, 0)); // the same image keeps its link (and its view log)
    }
    const counts = db.query<{ n: number; bytes: number }, [string, number]>("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM shares WHERE user_id = ? AND revoked = 0 AND expires_at > ?").get(s.userId, now)!;
    if (counts.n >= MAX_ACTIVE) return err(409, `you have ${MAX_ACTIVE} active shared links; revoke some first`);
    const data = takeUpload(s.userId, b?.upload);
    if (data === null) return err(400, "upload the image first (reload the dashboard if this keeps happening)");
    const got = { mime: b?.mime as unknown, data } as { mime?: unknown; data?: unknown };
    if (!got || typeof got.mime !== "string" || !MIME.has(got.mime) || typeof got.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(got.data)) return err(422, "only images can be shared as links");
    const bytes = Buffer.from(got.data, "base64");
    if (bytes.length < 1 || bytes.length > MAX_BYTES) return err(422, "image is too large to share");
    if (counts.bytes + bytes.length > MAX_USER_BYTES) return err(409, "shared assets use all the space allowed; revoke some first");
    if (got.mime === "image/svg+xml") { // the device checks too; a shared SVG must never carry active content
      const svg = bytes.toString("utf8");
      if (!/<svg\b/i.test(svg) || /<!DOCTYPE|<!ENTITY|<\s*(?:script|foreignObject)\b|\son[a-z]+\s*=|(?:xlink:)?href\s*=\s*["'](?!#)|url\(\s*["']?(?!#)|@import|javascript:/i.test(svg)) return err(422, "this SVG cannot be shared");
    }
    const tok = token(24), shareId = randomBytes(8).toString("hex");
    const safe = safeName(typeof name === "string" ? name : "image");
    db.query(`INSERT INTO shares (id, token_hash, token_sealed, user_id, device_id, source, label, name, mime, size, bytes, workspace_id, base_branch, branch, created_at, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(shareId, sha256(tok), seal(tok), s.userId, dev, source, clean(label, 160), safe, got.mime, bytes.length, bytes,
        workspaceId, baseBranchName, approvedBranch, now, now + days * 86_400_000);
    audit(s.userId, "share_created", `public link to ${safe} (${clean(label, 80)}), ${days} day${days === 1 ? "" : "s"}`, ip);
    return json(view(db.query<Row, [string]>("SELECT * FROM shares WHERE id = ?").get(shareId)!, 0));
  }

  if (path === "/api/shares/revoke") {
    const now = Date.now();
    if (b?.id === "all") {
      const n = db.query("UPDATE shares SET revoked = 1, bytes = x'' WHERE user_id = ? AND revoked = 0").run(s.userId).changes;
      audit(s.userId, "share_revoked", `all shared links (${n})`, ip);
      return json({ revoked: n });
    }
    if (typeof b?.id !== "string" || !HEX16.test(b.id)) return err(400, "invalid request");
    const r = db.query<{ name: string }, [string, string]>("SELECT name FROM shares WHERE id = ? AND user_id = ?").get(b.id, s.userId);
    if (!r) return err(404, "not found");
    db.query("UPDATE shares SET revoked = 1, bytes = x'', expires_at = MIN(expires_at, ?) WHERE id = ? AND user_id = ?").run(now, b.id, s.userId);
    audit(s.userId, "share_revoked", r.name, ip);
    return json({ revoked: 1 });
  }
  return null;
}

function logShareRequest(req: Request, shareId: string, ip: string, channel: "image" | "pixel" | "direct", now: number) {
  const visitorIp = clean(ip, 64);
  db.query("INSERT INTO share_views (share_id, ts, ip, ua, referer, location_status, channel) VALUES (?,?,?,?,?,?,?)")
    .run(shareId, now, visitorIp, clean(req.headers.get("user-agent") ?? "", 300), clean(req.headers.get("referer") ?? "", 300), config.ipGeolocation && publicIp(visitorIp) ? "pending" : "unavailable", channel);
  const metric = channel === "pixel" ? ", pixel_views = pixel_views + 1" : channel === "direct" ? ", direct_views = direct_views + 1" : "";
  db.query(`UPDATE shares SET views = views + 1${metric}, last_view = ? WHERE id = ?`).run(now, shareId);
  queueGeoLookup(visitorIp);
}

const noCacheHeaders = {
  "Cache-Control": "no-store, no-cache, private, max-age=0, must-revalidate",
  "CDN-Cache-Control": "no-store",
  "Cloudflare-CDN-Cache-Control": "no-store",
  "Surrogate-Control": "no-store",
  "Pragma": "no-cache",
  "Expires": "0",
  "X-Robots-Tag": "noindex, nofollow",
};

/** GET /s/<token>[/<name>]: a shared image or tracking pixel. Image loads may be proxied or cached by the host site. */
export function serveShare(req: Request, path: string, ip: string): Response | null {
  const m = /^\/s\/([A-Za-z0-9_-]{20,64})(?:\/[^/]{0,200})?$/.exec(path);
  if (!m) return null;
  if (!hit(`share:view:${ip}`, 240, 60_000)) return respond("slow down", 429, { "Cache-Control": "no-store" });
  const now = Date.now();
  const r = db.query<{ id: string; kind: string; mime: string; bytes: Uint8Array; name: string }, [string, number]>(
    "SELECT id, kind, mime, bytes, name FROM shares WHERE token_hash = ? AND revoked = 0 AND expires_at > ?").get(sha256(m[1]!), now);
  if (!r || !MIME.has(r.mime) || !r.bytes?.length) return respond("not found", 404, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
  if (req.method === "GET") {
    logShareRequest(req, r.id, ip, r.kind === "tracker" ? "pixel" : "image", now);
    if (Math.random() < 0.05) db.query("DELETE FROM share_views WHERE share_id = ? AND id <= (SELECT MAX(id) FROM share_views WHERE share_id = ?) - ?").run(r.id, r.id, KEEP_VIEWS);
  }
  return new Response(req.method === "HEAD" ? null : (r.bytes as unknown as BodyInit), {
    status: 200,
    headers: {
      "Content-Type": r.mime,
      "Content-Disposition": `inline; filename="${r.name.replace(/"/g, "")}"`,
      // opened directly, the image is a sandboxed document with nothing active; embedded elsewhere, it is just an image
      "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Referrer-Policy": "no-referrer",
      ...noCacheHeaders,
      ...(config.secureCookies ? { "Strict-Transport-Security": "max-age=63072000; includeSubDomains" } : {}),
    },
  });
}

/** GET /r/<token>: a reader explicitly opens a report tracker, bypassing image proxy caching. */
export function serveTrackedOpen(req: Request, path: string, ip: string): Response | null {
  const m = /^\/r\/([A-Za-z0-9_-]{20,64})$/.exec(path);
  if (!m) return null;
  if (!hit(`share:view:${ip}`, 240, 60_000)) return respond("slow down", 429, { ...noCacheHeaders });
  const now = Date.now();
  const r = db.query<{ id: string }, [string, number]>(
    "SELECT id FROM shares WHERE token_hash = ? AND kind = 'tracker' AND revoked = 0 AND expires_at > ?").get(sha256(m[1]!), now);
  if (!r) return respond("not found", 404, { ...noCacheHeaders });
  if (req.method === "GET") {
    logShareRequest(req, r.id, ip, "direct", now);
    if (Math.random() < 0.05) db.query("DELETE FROM share_views WHERE share_id = ? AND id <= (SELECT MAX(id) FROM share_views WHERE share_id = ?) - ?").run(r.id, r.id, KEEP_VIEWS);
  }
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Report view recorded</title><style>body{margin:0;background:#0b0d10;color:#e8edf5;font:16px system-ui,sans-serif;display:grid;min-height:100vh;place-items:center}.card{max-width:34rem;margin:1rem;padding:2rem;border:1px solid #303640;border-radius:12px;background:#11151a}h1{font-size:1.25rem}p{color:#aeb8c6;line-height:1.55}button{border:0;border-radius:7px;background:#8295ff;color:#101522;font:inherit;font-weight:600;padding:.65rem 1rem;cursor:pointer}</style></head><body><main class="card"><h1>Report view recorded</h1><p>This direct visit was recorded. Use the button to return to the report.</p><button id="back" type="button">Return to report</button></main><script>document.getElementById('back').addEventListener('click',()=>history.back())</script></body></html>`;
  return new Response(req.method === "HEAD" ? null : body, { status: 200, headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...noCacheHeaders,
    ...(config.secureCookies ? { "Strict-Transport-Security": "max-age=63072000; includeSubDomains" } : {}),
  } });
}

/** Expired and revoked links give their storage back; their view logs go after 90 days. */
export function pruneShares() {
  const now = Date.now();
  db.query("UPDATE shares SET bytes = x'' WHERE (revoked = 1 OR expires_at <= ?) AND length(bytes) > 0").run(now);
  db.query("DELETE FROM shares WHERE expires_at <= ? AND last_view <= ?").run(now - 90 * 86_400_000, now - 90 * 86_400_000);
}
setInterval(pruneShares, 3600_000).unref();
