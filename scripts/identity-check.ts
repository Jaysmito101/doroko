import { initiateKeyExchange } from "../shared/pqc.ts";
import { socketText } from "../shared/identity.ts";
import { testIdentity } from "./test-identity.ts";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch } from "../daemon/browsercdp.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-identity-"));
const port = 20000 + Math.floor(Math.random() * 20000);
const origin = "http://127.0.0.1:" + port;
Object.assign(process.env, { DOROKO_DATA: tmp, DOROKO_PUBLIC_URL: origin, DOROKO_PORT: String(port), LOCALAPPDATA: tmp, XDG_CONFIG_HOME: tmp });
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
  const offer = initiateKeyExchange().offer;
  const { root: acct, pk, sign } = test.signer;
  let captured = "";
  async function handshake(replay: boolean) {
    const ws = new WebSocket(origin.replace("http:", "ws:") + "/ws/dashboard", { headers: { origin } } as any);
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { ws.close(); reject(new Error("Handshake timed out")); }, 5000);
      ws.onclose = e => { clearTimeout(timer); resolve(String(e.code)); };
      ws.onmessage = async event => {
        const m = JSON.parse(String(event.data));
        if (m.t === "challenge") {
          if (!replay) {
            const sig = await sign(socketText(origin, m.nonce, acct, pk, offer));
            captured = JSON.stringify({ t: "e2e_open", ...offer, root: acct, pk, sig, cred: test.signer.cred });
          }
          ws.send(captured);
        } else {
          clearTimeout(timer);
          resolve(m.t);
          ws.close();
        }
      };
    });
  }
  if (await handshake(false) !== "e2e_open" || await handshake(true) !== "4003") throw new Error("Socket proof replay");
  console.log("PASS socket accepts signed offer once");
  const req = await test.request(origin + "/api/account");
  if (!(await fetch(req.clone())).ok || (await fetch(req)).status !== 401) throw new Error("HTTP replay");
  for (const change of [{ method: "PUT" }, { body: "changed" }, { target: "/api/devices" }, { target: "/api/account?q=1" }]) {
    const signed = await test.request(origin + "/api/account", { method: "POST", headers: { origin }, body: "{}" });
    const r = await fetch(origin + (change.target ?? "/api/account"), {
      headers: signed.headers, method: change.method ?? "POST", body: change.body ?? "{}"
    });
    if (r.status !== 401) throw new Error("Accepted modified request");
  }
  for (const path of ["login", "password/setup", "account/password", "account/key/reset", "account/totp/setup"]) {
    const r = await test.signedFetch(origin + "/api/" + path, { method: "POST", body: "{}", headers: {
      origin, "content-type": "application/json"
    } });
    if (r.status !== 404) throw new Error("Unexpected response from retired route " + path + " " + r.status);
  }
  console.log("PASS replay rejected and password routes retired");
  browser = await launch({ width: 1024, height: 768 });
  const { cdp } = browser;
  async function open(hash = "#login") {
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
  await owner.click("Create new account");
  await owner.wait("!!document.querySelector('.recovery-code')");
  const code = await owner.evaluate("document.querySelector('.recovery-code').textContent");
  await owner.evaluate("URL.createObjectURL = (b) => { window.saved = b; return 'data:,x' }");
  await owner.click("Save recovery file");
  await owner.wait("!!window.saved");
  const file = await owner.evaluate("window.saved.text()");
  await owner.click("Dismiss");
  const ready = "!!document.querySelector('.nav')";
  await owner.wait(ready);
  console.log("PASS create");
  const restored = await open("#recover");
  await restored.input("#code", code);
  await restored.click("Restore identity");
  await restored.wait("document.querySelector('[role=alert]')?.textContent.includes('Your devices keep')");
  await restored.click("From a file");
  await restored.wait("!!document.querySelector('#recovery-file')");
  await restored.evaluate("(()=>{const i=document.querySelector('#recovery-file'),d=new DataTransfer();d.items.add(new File([" + JSON.stringify(file) + "],'r.json'));i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}))})()");
  await Bun.sleep(300);
  await restored.click("Restore identity");
  await restored.wait(ready);
  console.log("PASS recover");
  await owner.evaluate("location.hash='#/account'");
  await owner.wait("document.body.innerText.includes('Copy browser pairing link')");
  await owner.evaluate("navigator.clipboard.writeText = async text => { window.pairLink = text }");
  await owner.click("Copy browser pairing link");
  const root = await owner.evaluate("window.pairLink.split('#pair=')[1]");
  async function approve(peer: Awaited<ReturnType<typeof open>>) {
    await peer.click("Pair this browser");
    await peer.wait("!!document.querySelector('.recovery-code')");
    const pairCode = await peer.evaluate("document.querySelector('.recovery-code').textContent");
    await owner.click("Review request");
    await owner.input("#browser-pair-code", pairCode);
    await owner.click("Approve browser");
    await peer.wait(ready);
  }
  await approve(await open("#pair=" + root));
  console.log("PASS link pairing");
  await owner.click("Show QR code");
  await owner.wait("document.querySelector('.pair-qr')?.naturalWidth > 0");
  const qr = await owner.evaluate("document.querySelector('.pair-qr').src");
  const peer = await open();
  await peer.wait("document.body.innerText.includes('Scan QR code')");
  if (!await peer.evaluate("document.featurePolicy.allowsFeature('camera') && !document.featurePolicy.allowsFeature('microphone')"))
    throw new Error("Unexpected camera or microphone policy");
  await peer.evaluate(`navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Denied', 'NotAllowedError') }`);
  await peer.click("Scan QR code");
  await peer.wait("document.querySelector('[role=alert]')?.textContent.includes('denied')");
  await peer.click("Back");
  // Feed the actual owner QR image through a video track, including camera teardown on cancel and success.
  await peer.evaluate(`navigator.mediaDevices.getUserMedia = async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 480;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 640, 480);
    ctx.imageSmoothingEnabled = false;
    const image = new Image();
    image.src = ${JSON.stringify(qr)};
    await image.decode();
    window.showCode = () => ctx.drawImage(image, 160, 80, 320, 320);
    return window.camera = canvas.captureStream(10);
  }`);
  const live = "window.camera?.getVideoTracks()[0].readyState === 'live'";
  const stopped = "window.camera?.getVideoTracks()[0].readyState === 'ended'";
  await peer.click("Scan QR code");
  await peer.wait(live);
  await peer.click("Cancel");
  await peer.wait(stopped);
  await peer.click("Scan QR code");
  await peer.wait(live);
  await peer.evaluate("window.showCode()");
  await peer.wait(stopped);
  await approve(peer);
  console.log("PASS QR pairing, camera denial and cleanup");
  await peer.evaluate("location.hash='#/account'");
  await peer.wait("document.body.innerText.includes('Enter recovery code')");
  if (await peer.evaluate("/Copy browser pairing link|Show QR code/.test(document.body.innerText)")) throw new Error("Unexpected owner authority");
  await peer.evaluate("location.reload()");
  await peer.wait(ready);
  console.log("PASS resume");
  await owner.evaluate("location.reload()");
  await owner.wait("[...document.querySelectorAll('button')].filter(b => b.textContent.trim()==='Revoke').length === 4");
  await owner.evaluate("window.confirm = () => true");
  await owner.click("Revoke");
  await peer.wait("document.body.innerText.includes('Continue on this browser')");
  await peer.click("Continue on this browser");
  await peer.wait("document.body.innerText.includes('invalid or revoked')");
  console.log("PASS revoked browser disconnected and denied reentry");
  await restored.evaluate("location.hash='#/account'; window.confirm = () => true");
  await restored.click("Sign out and forget this browser");
  await restored.wait("!!document.querySelector('.land')"); // nobody's browser any more: the first page
  await restored.evaluate("location.hash = '#login'");
  await restored.wait("document.body.innerText.includes('Create new account')");
  await restored.evaluate("location.reload()");
  await restored.wait("document.body.innerText.includes('Create new account')");
  if (await restored.evaluate("document.body.innerText.includes('Continue on this browser')")) throw new Error("Credential retained");
  console.log("PASS logout clears local keys");
  if (existsSync(join(tmp, "doroko-keys.db"))) throw new Error("The server made a database");
  console.log("PASS the server stored nothing");
} finally {
  browser?.stop();
  server.kill();
}
