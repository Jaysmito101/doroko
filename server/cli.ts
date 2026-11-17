import { db } from "./db.ts";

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
  if (!n || !/^[A-Za-z0-9._-]{1,64}$/.test(n)) throw new Error("username: 1-64 chars of A-Z a-z 0-9 . _ -");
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
    const hash = await newPassword();
    db.query("INSERT INTO users (username, pw_hash, created_at) VALUES (?,?,?)").run(u, hash, Date.now());
    console.log(`user '${u}' created`);
  } else if (group === "user" && cmd === "passwd") {
    const u = checkName(name);
    const hash = await newPassword();
    const r = db.query("UPDATE users SET pw_hash = ?, failed = 0, locked_until = 0 WHERE username = ?").run(hash, u);
    if (!r.changes) throw new Error("no such user");
    db.query("DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = ?)").run(u);
    console.log("password updated; all sessions revoked");
  } else if (group === "user" && cmd === "totp-reset") {
    const r = db.query("UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_step = 0, recovery = '[]' WHERE username = ?").run(checkName(name));
    if (!r.changes) throw new Error("no such user");
    db.query("DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = ?)").run(name!);
    console.log("2FA disabled for user; all sessions revoked");
  } else if (group === "user" && cmd === "remove") {
    db.query("DELETE FROM audit WHERE user_id = (SELECT id FROM users WHERE username = ?)").run(name!);
    const r = db.query("DELETE FROM users WHERE username = ?").run(checkName(name));
    console.log(r.changes ? "user removed (with their sessions and devices)" : "no such user");
  } else if (group === "user" && cmd === "list") {
    for (const u of db.query<{ username: string; created_at: number }, []>("SELECT username, created_at FROM users").all())
      console.log(u.username, new Date(u.created_at).toISOString());
  } else {
    console.log("usage: bun run cli user <add|passwd|remove> <name> | bun run cli user list");
    process.exit(1);
  }
} catch (e) {
  console.error("error:", e instanceof Error ? e.message : e);
  process.exit(1);
}
