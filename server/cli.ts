import { db } from "./db.ts";
import { createPendingUser, issuePasswordSetup, validUsername } from "./useradmin.ts";

const [group, cmd, name] = Bun.argv.slice(2);

async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("password prompt requires an interactive terminal");
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let buf = "";
  return new Promise((res) => {
    const onData = (d: Buffer) => {
      for (const ch of d.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.setRawMode(false); process.stdin.pause(); process.stdin.off("data", onData);
          process.stdout.write("\n"); return res(buf);
        }
        if (ch === "\x03") { process.stdout.write("\n"); process.exit(130); }
        if (ch === "\x7f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

function checkName(n?: string): string {
  if (!n || !validUsername(n)) throw new Error("username: 1-64 chars of A-Z a-z 0-9 . _ -");
  return n;
}
async function newPassword(): Promise<string> {
  const p = await readSecret("Password: ");
  if (p.length < 12) throw new Error("password must be at least 12 characters");
  if (p.length > 256) throw new Error("password too long");
  if (p !== (await readSecret("Confirm:  "))) throw new Error("passwords do not match");
  return Bun.password.hash(p, { algorithm: "argon2id" });
}

try {
  if (group === "user" && cmd === "add") {
    const u = checkName(name);
    const count = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM users").get()!.count;
    const invite = await createPendingUser(u, count === 0); // bootstrap the first account as administrator
    console.log(`user '${u}' created${count === 0 ? " as the first administrator" : ""}`);
    console.log("One-time password setup link (expires in 24 hours):");
    console.log(invite.setupUrl);
  } else if (group === "user" && cmd === "passwd") {
    const u = checkName(name);
    const hash = await newPassword();
    const r = db.query("UPDATE users SET pw_hash = ?, password_setup_hash = NULL, password_setup_expires = NULL, failed = 0, locked_until = 0 WHERE username = ?").run(hash, u);
    if (!r.changes) throw new Error("no such user");
    db.query("DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = ?)").run(u);
    console.log("password updated; all sessions revoked");
  } else if (group === "user" && cmd === "reset-password") {
    const u = checkName(name);
    const row = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?").get(u);
    if (!row) throw new Error("no such user");
    const invite = await issuePasswordSetup(row.id);
    if (!invite) throw new Error("no such user");
    console.log(`Password setup link for '${u}' (expires in 24 hours; existing sessions revoked):`);
    console.log(invite.setupUrl);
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
  } else if (group === "user" && cmd === "totp-reset") {
    const r = db.query("UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_step = 0, recovery = '[]' WHERE username = ?").run(checkName(name));
    if (!r.changes) throw new Error("no such user");
    db.query("DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = ?)").run(name!);
    console.log("2FA disabled for user; all sessions revoked");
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
    for (const u of db.query<{ username: string; is_admin: number; password_setup_hash: string | null; created_at: number }, []>(
      "SELECT username, is_admin, password_setup_hash, created_at FROM users ORDER BY username COLLATE NOCASE").all())
      console.log(`${u.username}\t${u.is_admin ? "admin" : "user"}\t${u.password_setup_hash ? "password setup required" : "active"}\t${new Date(u.created_at).toISOString()}`);
  } else {
    console.log("usage: bun run cli user <add|passwd|reset-password|admin|unadmin|remove|totp-reset> <name> | bun run cli user list");
    process.exit(1);
  }
} catch (e) {
  console.error("error:", e instanceof Error ? e.message : e);
  process.exit(1);
}
