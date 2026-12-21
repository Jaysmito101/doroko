import { db } from "./db.ts";
import { config } from "./config.ts";
import { sha256, token } from "./crypto.ts";
const validUsername = (name: string) => /^[A-Za-z0-9._-]{1,64}$/.test(name);

const [group, cmd, name] = Bun.argv.slice(2);

function checkName(n?: string): string {
  if (!n || !validUsername(n)) throw new Error("username: 1-64 chars of A-Z a-z 0-9 . _ -");
  return n;
}
try {
  if (group === "user" && cmd === "migrate") {
    const secret = token();
    const result = db.query(`INSERT OR REPLACE INTO identity_claims(user_id,digest,expires)
      SELECT id,?,? FROM users WHERE username=? AND NOT EXISTS (SELECT 1 FROM account_keys WHERE user_id=users.id)`)
      .run(sha256(secret), Date.now() + 900_000, checkName(name));
    if (!result.changes) throw new Error("Unknown user or identity already exists");
    console.log("Private one-time migration link (15 minutes)", config.origin + "/#claim=" + secret);
  } else if (group === "user" && cmd === "admin") {
    const u = checkName(name);
    const r = db.query("UPDATE users SET is_admin = 1 WHERE username = ?").run(u);
    if (!r.changes) throw new Error("no such user");
    console.log(`'${u}' is now an administrator`);
  } else if (group === "user" && cmd === "unadmin") {
    const u = checkName(name);
    const result = db.transaction(() => {
      const row = db.query<{ id: number; is_admin: number }, [string]>("SELECT id, is_admin FROM users WHERE username = ?").get(u);
      if (!row) return "missing";
      if (row.is_admin && db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM users WHERE is_admin = 1").get()!.count <= 1) return "last-admin";
      db.query("UPDATE users SET is_admin = 0 WHERE id = ?").run(row.id);
      return "ok";
    })();
    if (result === "missing") throw new Error("no such user");
    if (result === "last-admin") throw new Error("promote another administrator before removing the last administrator");
    console.log(`'${u}' is no longer an administrator`);
  } else if (group === "user" && cmd === "remove") {
    const u = checkName(name);
    const result = db.transaction(() => {
      const row = db.query<{ id: number; is_admin: number }, [string]>("SELECT id, is_admin FROM users WHERE username = ?").get(u);
      if (!row) return "missing";
      if (row.is_admin && db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM users WHERE is_admin = 1").get()!.count <= 1) return "last-admin";
      db.query("DELETE FROM audit WHERE user_id = ?").run(row.id);
      db.query("DELETE FROM users WHERE id = ?").run(row.id);
      return "ok";
    })();
    if (result === "missing") throw new Error("no such user");
    if (result === "last-admin") throw new Error("promote another administrator before removing the last administrator");
    console.log("user removed (with their sessions and devices)");
  } else if (group === "user" && cmd === "list") {
    for (const u of db.query<{ username: string; is_admin: number; created_at: number }, []>(
      "SELECT username, is_admin, created_at FROM users ORDER BY username COLLATE NOCASE").all())
      console.log(`${u.username}\t${u.is_admin ? "admin" : "user"}\t${new Date(u.created_at).toISOString()}`);
  } else {
    console.log("usage: bun run cli user <migrate|admin|unadmin|remove> <name> | bun run cli user list");
    process.exit(1);
  }
} catch (e) {
  console.error("error:", e instanceof Error ? e.message : e);
  process.exit(1);
}
