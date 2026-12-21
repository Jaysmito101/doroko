import { db } from "./db.ts";
import { err, json } from "./http.ts";
import { audit } from "./audit.ts";
import type { Session } from "./auth.ts";

export async function handleAdmin(req: Request, s: Session, path: string, ip = "", onUserRemoved: (userId: number, deviceIds: string[]) => void = () => {}): Promise<Response | null> {
  if (!path.startsWith("/api/admin/")) return null;
  const actor = db.query<{ is_admin: number }, [number]>("SELECT is_admin FROM users WHERE id = ?").get(s.userId);
  if (!actor?.is_admin) return err(403, "administrator access required");

  if (path === "/api/admin/users" && req.method === "GET") {
    const users = db.query<{ id: number; username: string; is_admin: number; created_at: number }, []>(
      "SELECT id, username, is_admin, created_at FROM users ORDER BY username COLLATE NOCASE").all();
    return json(users.map((user) => ({
      id: user.id,
      username: user.username,
      isAdmin: !!user.is_admin,
      createdAt: user.created_at,
      current: user.id === s.userId,
    })));
  }

  const remove = /^\/api\/admin\/users\/(\d+)$/.exec(path);
  if (remove && req.method === "DELETE") {
    const targetId = Number(remove[1]);
    if (targetId === s.userId) return err(409, "sign in as another administrator before removing this account");
    const outcome = db.transaction(() => {
      const stillAdmin = db.query<{ is_admin: number }, [number]>("SELECT is_admin FROM users WHERE id = ?").get(s.userId);
      if (!stillAdmin?.is_admin) return { status: "forbidden" as const };
      const target = db.query<{ username: string; is_admin: number }, [number]>("SELECT username, is_admin FROM users WHERE id = ?").get(targetId);
      if (!target) return { status: "missing" as const };
      if (target.is_admin) {
        const admins = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM users WHERE is_admin = 1").get()!.count;
        if (admins <= 1) return { status: "last-admin" as const };
      }
      const deviceIds = db.query<{ id: string }, [number]>("SELECT id FROM devices WHERE owner_id = ?").all(targetId).map((device) => device.id);
      db.query("DELETE FROM audit WHERE user_id = ?").run(targetId);
      audit(s.userId, "user_removed", target.username, ip);
      db.query("DELETE FROM users WHERE id = ?").run(targetId);
      return { status: "removed" as const, deviceIds };
    })();
    if (outcome.status === "forbidden") return err(403, "administrator access required");
    if (outcome.status === "missing") return err(404, "no such user");
    if (outcome.status === "last-admin") return err(409, "promote another administrator before removing the last administrator");
    onUserRemoved(targetId, outcome.deviceIds);
    return json({ ok: true });
  }

  return err(404, "not found");
}
