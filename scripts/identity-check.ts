import { testIdentity } from "./test-identity.ts";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch } from "../daemon/browsercdp.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-identity-"));
const port = 20000 + Math.floor(Math.random() * 20000);
const origin = "http://127.0.0.1:" + port;
Object.assign(process.env, { DOROKO_DATA: tmp, DOROKO_PUBLIC_URL: origin, DOROKO_PORT: String(port), LOCALAPPDATA: tmp, XDG_CONFIG_HOME: tmp });
// Exercise the NOT NULL password column and preserve the existing administrator's ID.
const db = new Database(join(tmp, "doroko.db"));
db.run("CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, pw_hash TEXT NOT NULL, is_admin INTEGER DEFAULT 0, created_at INTEGER NOT NULL)");
db.run("INSERT INTO users VALUES(42,'legacy','unused',1,0)");
const server = Bun.spawn([process.execPath, "server/index.ts"], { env: { ...process.env, DOROKO_HOST: "127.0.0.1" }, stdout: "ignore", stderr: "inherit" });
let browser: Awaited<ReturnType<typeof launch>> | undefined;
try {
  for (let i = 0; i < 80; i++) {
    if (await fetch(origin).then(r => r.ok).catch(() => false)) break;
    await Bun.sleep(100);
  }
  if (server.exitCode !== null || !(await fetch(origin)).ok) throw new Error("Server startup failed");
  const test = await testIdentity(origin);
  if ((await test.replay()).status !== 403) throw new Error("Accepted replay");
  for (const path of ["login", "password/setup", "account/password", "account/key/reset", "account/totp/setup"]) {
    const r = await fetch(origin + "/api/" + path, { method: "POST", body: "{}", headers: {
      origin, cookie: test.cookie, "x-csrf-token": test.csrf, "content-type": "application/json"
    } });
    if (r.status !== 404) throw new Error("Unexpected response from retired route " + path + " " + r.status);
  }
  console.log("PASS replay rejected and password routes retired");
  browser = await launch({ width: 1024, height: 768 });
  const { cdp } = browser;
  async function open(hash = "") {
    const { browserContextId } = await cdp.send<any>("Target.createBrowserContext", {});
    const { targetId } = await cdp.send<any>("Target.createTarget", { browserContextId, url: origin + "/" + hash });
    const { sessionId } = await cdp.send<any>("Target.attachToTarget", { targetId, flatten: true });
    cdp.on((m,p,s)=>{ if (s === sessionId && m === "Runtime.exceptionThrown") console.log(p.exceptionDetails.exception?.description); });
    await cdp.send("Runtime.enable", {}, sessionId);
    const evaluate = async (expression: string) => (await cdp.send<any>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)).result?.value;

    async function wait(expr: string) {
      for (let i=0; i<120; i++) {
        if (await evaluate(expr).catch(() => false)) return;
        await Bun.sleep(150);
      }
      throw new Error("Timeout waiting for " + expr + " " + await evaluate("document.querySelector('[role=alert]')?.textContent"));
    }
    async function click(label: string) {
      const button = "[...document.querySelectorAll('button')].reverse().find(b=>!b.disabled && b.textContent.trim()===" + JSON.stringify(label) + ")";
      await wait("!!" + button);
      await evaluate(button + ".click()");
    }
    async function input(selector: string, value: string) {
      await wait("!!document.querySelector('" + selector + "')");
      await evaluate("(()=>{const i=document.querySelector('" + selector + "');i.value=" + JSON.stringify(value) + ";i.dispatchEvent(new Event('input',{bubbles:true}))})()");
    }
    return { wait, click, input, evaluate };
  }
  const owner = await open();
  await owner.click("Create identity");
  await owner.wait("!!document.querySelector('.recovery-code')");
  const code = await owner.evaluate("document.querySelector('.recovery-code').textContent");
  await owner.click("I saved it");
  const ready = "!!document.querySelector('.nav')";
  await owner.wait(ready);
  console.log("PASS create");
  const restored = await open();
  await restored.click("Use recovery code");
  await restored.input("#code", code);
  await restored.click("Restore identity");
  await restored.wait(ready);
  console.log("PASS recover");
  await owner.evaluate("location.hash='#/account'");
  await owner.wait("document.body.innerText.includes('Copy browser pairing link')");
  const root = await owner.evaluate("fetch('/api/account/key').then(r=>r.json()).then(k=>k.rootPk)");
  const peer = await open("#pair=" + root);
  await peer.click("Pair this browser");
  await peer.wait("!!document.querySelector('.recovery-code')");
  const pairCode = await peer.evaluate("document.querySelector('.recovery-code').textContent");
  await owner.click("Review request");
  await owner.input("#browser-pair-code", pairCode);
  await owner.click("Approve browser");
  await peer.wait(ready);
  console.log("PASS pair");
  await peer.evaluate("location.hash='#/account'");
  await peer.wait("document.body.innerText.includes('Enter recovery code')");
  if (await peer.evaluate("document.body.innerText.includes('Copy browser pairing link')")) throw new Error("Unexpected owner authority");
  await peer.click("Sign out");
  await peer.click("Continue on this browser");
  await peer.wait(ready);
  console.log("PASS resume");
  await owner.evaluate("location.reload()");
  await owner.wait("document.querySelectorAll('button').length > 0 && [...document.querySelectorAll('button')].filter(b => b.textContent.trim()==='Revoke').length === 3");
  await owner.evaluate("window.confirm = () => true");
  await owner.click("Revoke");
  await peer.wait("fetch('/api/me').then(r => r.status === 401)");
  await peer.evaluate("location.reload()");
  await peer.click("Continue on this browser");
  await peer.wait("document.body.innerText.includes('invalid or revoked')");
  console.log("PASS revoke session and deny new challenges");
  const migrate = Bun.spawnSync([process.execPath, "server/cli.ts", "user", "migrate", "legacy"], { env: { ...process.env } });
  const hash = migrate.stdout.toString().match(/#claim=[A-Za-z0-9_-]+/)?.[0];
  if (!hash) throw new Error("No migration link");
  const legacy = await open(hash);
  await legacy.click("Migrate to a key");
  await legacy.click("I saved it");
  await legacy.wait(ready);
  if (!db.query("SELECT 1 FROM account_keys JOIN users ON user_id=id WHERE id=42 AND is_admin=1").get()) throw new Error("Lost ownership");
  const repeat = await open(hash);
  await repeat.click("Migrate to a key");
  await repeat.wait("document.body.innerText.includes('Invalid or expired migration link')");
  console.log("PASS migrate once and retain administrator ID");
} finally {
  browser?.stop();
  server.kill();
  db.close();
}
