import { testIdentity } from "./test-identity.ts";
// Browser checks for the dashboard: a real server, a real device daemon, a throwaway repo and a fake `claude`, driven with Chrome/Edge
// at phone and desktop sizes. Optional: it needs `puppeteer-core` (bun add -d puppeteer-core) and a Chrome/Edge/Chromium install
// (or CHROME_PATH). Without them it says so and exits 0, so it never blocks a plain checkout.
//   bun scripts/ui-check.ts
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createEncryptedDashboardClient } from "./dashboard-client.ts";

const root = join(import.meta.dir, "..");
let puppeteer: any;
try { puppeteer = (await import("puppeteer-core")).default; } catch { console.log("ui-check skipped: puppeteer-core is not installed (bun add -d puppeteer-core)"); process.exit(0); }
const candidates = [
  process.env.CHROME_PATH, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge",
].filter(Boolean) as string[];
const exe = candidates.find((p) => existsSync(p));
if (!exe) { console.log("ui-check skipped: no Chrome/Edge/Chromium found (set CHROME_PATH)"); process.exit(0); }

const tmp = mkdtempSync(join(tmpdir(), "doroko-ui-"));
const home = join(tmp, "home"), repo = join(home, "demo-app");
mkdirSync(join(repo, "src"), { recursive: true });
const PORT = 9100 + Math.floor(Math.random() * 800), B = `http://localhost:${PORT}`;
const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo, env: { ...process.env, HOME: home, USERPROFILE: home } });
const NL = String.fromCharCode(10);
const gitout = (...a: string[]) => new TextDecoder().decode(git(...a).stdout).trim();

writeFileSync(join(home, ".gitconfig"), ["[user]", "  name = Demo", "  email = d@d", ""].join(NL));
git("init", "-q", "-b", "main");
const appLines = ["import { serve } from \"./server\";", "", "// Start the app", "export function main(port: number) {", "  const name = \"demo\";", "  return serve(port, name);", "}", ""];
writeFileSync(join(repo, "src", "app.ts"), appLines.join(NL));
writeFileSync(join(repo, "README.md"), "# demo" + NL + "hello" + NL);
writeFileSync(join(repo, "pixel.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
git("add", "-A"); git("commit", "-qm", "Initial commit");
writeFileSync(join(repo, "src", "app.ts"), appLines.join(NL).replace("demo", "demo-v2"));
writeFileSync(join(repo, "NOTES.md"), "todo" + NL);

process.env.DOROKO_DATA = join(tmp, "data"); process.env.DOROKO_PORT = String(PORT); process.env.DOROKO_PUBLIC_URL = B;
const { db } = await import(join(root, "server", "db.ts"));
const procs: Bun.Subprocess[] = [];
procs.push(Bun.spawn([process.execPath, "server/index.ts"], { cwd: root, env: { ...process.env }, stdout: "ignore", stderr: "inherit" }));
for (let i = 0; i < 50; i++) { try { await fetch(B); break; } catch { await Bun.sleep(100); } }

// the fake agent goes first on the device's PATH
const fakeBin = join(tmp, "fakebin"); mkdirSync(fakeBin, { recursive: true });
Bun.spawnSync([process.execPath, "build", "--compile", join(root, "scripts", "fake-agent.ts"), "--outfile", join(fakeBin, "claude" + (process.platform === "win32" ? ".exe" : ""))], { cwd: root });
const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
const dEnv: Record<string, string | undefined> = { ...process.env, [pathKey]: fakeBin + delimiter + (process.env[pathKey] ?? ""), USERPROFILE: home, HOME: home, LOCALAPPDATA: join(home, "AppData", "Local"), XDG_CONFIG_HOME: join(home, ".config") };
const polDir = process.platform === "win32" ? join(home, "AppData", "Local", "Doroko") : process.platform === "darwin" ? join(home, "Library", "Application Support", "Doroko") : join(home, ".config", "doroko");
mkdirSync(polDir, { recursive: true });
writeFileSync(join(polDir, "policy.json"), JSON.stringify({ agents: { enabled: true } }));

const { signer, signedFetch, code: recoveryCode, proof, pinDevice } = await testIdentity(B);
const en = await (await signedFetch(B + "/api/enroll", { method: "POST", headers: { origin: B, "content-type": "application/json" }, body: JSON.stringify({ platform: "linux" }) })).json();
Bun.spawnSync([process.execPath, "daemon/main.ts", "enroll", "--server", B], { cwd: root, env: { ...dEnv, DOROKO_TOKEN: /'([^']+)'/.exec(en.command)![1]! } as any });
const cred = await pinDevice(polDir);
procs.push(Bun.spawn([process.execPath, "daemon/main.ts", "run"], { cwd: root, env: dEnv as any, stdout: "ignore", stderr: "inherit" }));
let devId = "";
for (let i = 0; i < 80 && !devId; i++) { const d = await (await signedFetch(B + "/api/devices")).json(); if (d[0]?.online) devId = d[0].id; else await Bun.sleep(150); }
await signedFetch(B + "/api/account/key/creds", { method: "POST", headers: { origin: B, "content-type": "application/json" }, body: JSON.stringify({ cred }) });
const dashboard = createEncryptedDashboardClient(B, signer, (deviceId) => db.query<{ idpk: string }, [string]>("SELECT idpk FROM devices WHERE id = ?").get(deviceId)?.idpk || undefined, proof);
const rpc = async (method: string, params: any = {}) => (await dashboard.rpc(devId, method, params)).data.result;
const ws = (await rpc("ws.add", { path: repo })).id;
const base = `#/d/${devId}/w/${ws}`;

const results: string[] = [];
const ok = (c: boolean, m: string) => { results.push((c ? "PASS " : "FAIL ") + m); };
const sleep = Bun.sleep;
const browser = await puppeteer.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] });

async function open(w: number, h: number, mobile: boolean, scheme: "dark" | "light" = "dark") {
  if (mobile && process.env.UI_PHONE) { const [pw, ph] = process.env.UI_PHONE.split("x").map(Number); if (pw && ph) { w = pw; h = ph; } } // e.g. UI_PHONE=320x568 to stress a small phone
  const ctx = await browser.createBrowserContext();
  await ctx.overridePermissions(B, ["clipboard-read", "clipboard-write", "clipboard-sanitized-write"]); // so the copy buttons can be checked
  const page = await ctx.newPage();
  await page.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
  page.on("pageerror", (e: Error) => results.push("FAIL pageerror " + e.message));
  await page.goto(B, { waitUntil: "networkidle0" });
  await clickText(page, /Use recovery code/);
  await page.type("#code", recoveryCode);
  await clickText(page, /Restore identity/);
  await page.waitForSelector(".nav");
  return page;
}
const go = async (page: any, hash: string, wait = 900) => { await page.evaluate((h: string) => { location.hash = h; }, hash); await sleep(wait); };
const text = (page: any) => page.evaluate(() => document.body.innerText) as Promise<string>;
const clickText = async (page: any, re: RegExp) => {
  const hit = await page.evaluate((src: string) => { const b = [...document.querySelectorAll("button, a.btn")].find((x) => new RegExp(src).test(x.textContent || "") && !(x as HTMLButtonElement).disabled) as HTMLElement | undefined; b?.click(); return !!b; }, re.source);
  if (!hit) throw new Error("no button " + re);
  await sleep(800);
};

try {
  // ---------- accessibility: every control has a name, every field a label, on the main screens ----------
  {
    const page = await open(390, 844, true);
    const routes = ["#/", "#/devices", `#/d/${devId}`, `#/d/${devId}/logs`, `${base}/files`, `${base}/files?view=file&path=src%2Fapp.ts`, `${base}/git?g=changes`, `${base}/git?g=history`, `${base}/git?g=branches`, `${base}/git?g=stash`, `${base}/agent`, "#/account"];
    for (const r of routes) {
      await go(page, r, 1100);
      const bad: string[] = await page.evaluate(() => {
        const out: string[] = [];
        const nm = (e: Element) => (e.getAttribute("aria-label") || e.getAttribute("title") || (e as HTMLElement).innerText || "").trim();
        document.querySelectorAll("button, a[href], [role=option], [role=tab]").forEach((e) => { if (!nm(e)) out.push("no name: " + e.outerHTML.slice(0, 90)); });
        document.querySelectorAll("input:not([type=hidden]):not([type=file]), textarea, select").forEach((e) => {
          const id = e.getAttribute("id");
          if (!(e.getAttribute("aria-label") || e.getAttribute("aria-labelledby") || (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) || e.closest("label"))) out.push("unlabelled: " + e.outerHTML.slice(0, 90));
        });
        document.querySelectorAll("img").forEach((e) => { if (!e.hasAttribute("alt")) out.push("img without alt"); });
        return out;
      });
      ok(bad.length === 0, `accessibility ${r.split("#")[1]}${bad.length ? ": " + bad.join(" | ") : ""}`);
      ok(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), `no horizontal overflow ${r.split("#")[1]}`);
    }
    await page.close();
  }

  // ---------- losing the connection is said out loud, and the screen stays ----------
  {
    const page = await open(390, 844, true);
    await go(page, `${base}/files`, 1200);
    ok(!(await page.$(".offline")), "offline banner: not shown while online");
    await page.setOfflineMode(true);
    await page.waitForSelector(".offline", { timeout: 5000 });
    ok(!!(await page.$(".crumbs")), "offline banner: appears when the connection drops, and the screen stays");
    await page.setOfflineMode(false);
    await page.waitForFunction(() => !document.querySelector(".offline"), { timeout: 5000 });
    ok(true, "offline banner: goes away when the connection returns");
    await page.close();
  }

  // ---------- picking a file with @ and typing straight on must not scramble the text ----------
  {
    const page = await open(1360, 860, false);
    await go(page, `${base}/agent`, 900);
    await page.waitForSelector("textarea");
    let good = true;
    for (let round = 0; round < 3 && good; round++) {
      await page.$eval(".composer textarea", (e: any) => { e.value = ""; e.dispatchEvent(new Event("input", { bubbles: true })); });
      await sleep(150);
      await page.click(".composer textarea"); await page.type(".composer textarea", "see @pix");
      await page.waitForSelector(".suggest-opt", { timeout: 6000 });
      await page.keyboard.press("Enter");
      await page.keyboard.type("and then some more words typed fast", { delay: 0 });
      await sleep(300);
      good = (await page.$eval(".composer textarea", (e: any) => e.value as string)) === "see @pixel.png and then some more words typed fast";
    }
    ok(good, "composer: typing straight after picking an @file keeps its order");
    await page.close();
  }

  // ---------- the tab title says where you are ----------
  {
    const page = await open(390, 844, true);
    const title = async (hash: string) => { await go(page, hash, 1300); return page.title(); };
    ok(/^demo-app · Files · Doroko$/.test(await title(`${base}/files`)), "tab title: a workspace's Files tab");
    ok(/^demo-app · Git · Doroko$/.test(await title(`${base}/git?g=changes`)), "tab title: a workspace's Git tab");
    ok(/^Account · Doroko$/.test(await title("#/account")), "tab title: Account");
    ok(/^Devices · Doroko$/.test(await title("#/devices")), "tab title: Devices");
    ok(/^Chats · Doroko$/.test(await title("#/")), "tab title: Chats");
    await page.close();
  }

  // ---------- agent chat at phone size: tag a file, attach an image, stream, markdown, tool call, image out, copy, retry, rename, delete ----------
  for (const [name, w, h, mobile] of [["phone", 390, 844, true], ["desktop", 1360, 860, false]] as const) {
    const page = await open(w, h, mobile);
    page.on("dialog", (d: any) => void d.accept("Auth deep dive"));
    await go(page, `${base}/agent`);
    await page.waitForSelector("textarea");
    await page.click("textarea"); await page.type("textarea", "@sr");
    await page.waitForSelector(".suggest-opt", { timeout: 8000 }); await sleep(200);
    ok((await page.$$eval(".suggest-opt", (els: Element[]) => els.map((e) => e.textContent))).some((t: string | null) => /^src\//.test(t ?? "")), `${name}: @ also offers folders`);
    await page.keyboard.down("Control"); await page.keyboard.press("a"); await page.keyboard.up("Control"); await page.keyboard.press("Backspace"); await sleep(300);
    await page.click("textarea"); await page.type("textarea", "Explain RICH auth in @pix");
    await page.waitForSelector(".suggest-opt", { timeout: 8000 }); await sleep(200);
    ok((await page.$$eval(".suggest-opt", (els: Element[]) => els.map((e) => e.textContent))).some((t: string | null) => /pixel\.png/.test(t ?? "")), `${name}: @ offers matching files`);
    await page.keyboard.press("Enter");
    const png = join(tmp, "shot.png");
    writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
    await (await page.$("input[type=file]")).uploadFile(png);
    await page.waitForSelector(".composer-img");
    ok((await page.$$(".composer-img")).length === 1, `${name}: an attached image shows as a thumbnail`);
    await page.click(".composer-send");
    await page.waitForSelector(".transcript .turn", { timeout: 10000 });
    await page.waitForFunction(() => document.querySelector(".md-imgbtn img") !== null, { timeout: 20000 });
    await sleep(400);
    const t = await text(page);
    ok(/How auth works/.test(t) && !!(await page.$(".md-code pre code")) && !!(await page.$(".md table")) && !!(await page.$(".md ol li")), `${name}: markdown reply renders as real elements`);
    ok(!!(await page.$(".step .step-verb")) && /Searched/.test(t), `${name}: what the agent did is told in words`);
    ok(await page.$eval(".md-imgbtn img", (i: any) => i.complete && i.naturalWidth > 0), `${name}: the image the agent pointed at shows inline`);
    ok(!!(await page.$(".msg-user .chip, .msg-user .att")), `${name}: the message shows its attachment`);
    ok(!!(await page.$(".reply-actions")), `${name}: finished replies offer Copy`);
    ok(/200 in · 1\.0k cached · 340 out/.test(await page.$eval(".reply-actions .usage", (e: Element) => e.textContent ?? "").catch(() => "")), `${name}: the usage line separates new and cached input`);
    await page.bringToFront(); // the clipboard only works for a focused page
    // the conversation's actions are in its ⋯ menu (a sheet on a phone, a popover on a desktop)
    const headAction = async (item: RegExp, _icon: string) => {
      await page.click('.chat-head button[aria-label="Conversation options"]'); await sleep(400);
      await page.evaluate((src: string) => { ([...document.querySelectorAll(".menu-item")].find((x) => new RegExp(src).test(x.textContent ?? "")) as HTMLElement).click(); }, item.source);
    };
    if (mobile) {
      const room = await page.evaluate(() => ({ nav: getComputedStyle(document.querySelector(".nav")!).display, top: document.querySelector(".top") ? getComputedStyle(document.querySelector(".top")!).display : "none", transcript: document.querySelector(".transcript")!.getBoundingClientRect().height, vh: innerHeight, composer: document.querySelector(".composer")!.getBoundingClientRect().height }));
      ok(room.nav === "none" && room.top === "none" && room.transcript > room.vh * 0.7 && room.composer < 70, `${name}: an open conversation gets the whole phone screen (${JSON.stringify(room)})`);
    } else {
      await page.focus(".composer textarea");
      await page.keyboard.sendCharacter("A draft that wraps when the chat narrows. ".repeat(4));
      await page.click('.reply-actions button[aria-label^="Reply in a side thread"]');
      await page.waitForSelector(".thread-panel .composer-send");
      await page.waitForFunction(() => {
        const draft = document.querySelector<HTMLTextAreaElement>(".composer textarea")!;
        return draft.value.length > 0 && draft.scrollHeight <= draft.clientHeight + 1;
      });
      const fits = () => page.evaluate(() => {
        const boxes = [...document.querySelectorAll(".composer")];
        return boxes.length === 2 && boxes.every((c) => {
          const pane = c.closest(".chat")!.querySelector(".transcript-wrap")!.getBoundingClientRect();
          const box = c.querySelector(".composer-box")!.getBoundingClientRect();
          const send = c.querySelector(".composer-send")!, r = send.getBoundingClientRect();
          return box.left >= pane.left && box.right <= pane.right && send.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        });
      });
      ok(await fits(), "both message boxes and send buttons fit beside a side thread");
      await page.focus(".thread-resize");
      await page.keyboard.press("ArrowLeft");
      ok(await fits(), "both message boxes stay in their panes after resizing");
      await page.click(".thread-close");
      await page.waitForSelector(".thread-panel", { hidden: true });
      await page.$eval(".composer textarea", (e: HTMLTextAreaElement) => { e.value = ""; e.dispatchEvent(new Event("input", { bubbles: true })); });
    }
    await headAction(/Copy as Markdown/, "Copy as Markdown"); await sleep(400);
    const clip: string = await page.evaluate(() => navigator.clipboard.readText()).catch((e: Error) => "ERR " + e.message);
    const copied = /## You/.test(clip) && /## Agent/.test(clip) && /> Tool: Glob/.test(clip) && /How auth works/.test(clip);
    ok(copied, `${name}: Copy conversation puts the whole thread on the clipboard as markdown` + (copied ? "" : " [got " + JSON.stringify(clip.slice(0, 300)) + "]"));
    await headAction(/^Rename/, "Rename conversation"); await sleep(900);
    ok(/Auth deep dive/.test(await page.$eval(".chat-title", (e: Element) => e.textContent ?? "")), `${name}: Rename changes the title`);
    await page.click(".composer textarea"); await page.type(".composer textarea", "FAIL now"); await page.click(".composer-send");
    await page.waitForSelector('button[aria-label="Try again"]', { timeout: 15000 });
    ok(/simulated failure/.test(await text(page)), `${name}: a failed reply shows the agent's error and offers Try again`);
    await page.click(".composer textarea"); await page.keyboard.press("ArrowUp");
    ok((await page.$eval(".composer textarea", (e: any) => e.value as string)) === "FAIL now", `${name}: up arrow in an empty message box recalls the last message sent`);
    await page.keyboard.type("!"); // typing continues at the end of the recalled text
    ok((await page.$eval(".composer textarea", (e: any) => e.value as string)) === "FAIL now!", `${name}: and the caret is at the end of it`);
    if (mobile) { await page.click(".chat-back"); await sleep(600); }
    await page.click(".thread .thread-menu button"); await sleep(400);
    await page.evaluate(() => { ([...document.querySelectorAll(".menu-item")].find((x) => /Delete/.test(x.textContent ?? "")) as HTMLElement).click(); }); await sleep(1000);
    ok(!(await page.$(".thread")), `${name}: deleting removes the conversation`);
    await page.close();
  }

  // ---------- git buttons in the commit view ----------
  {
    const page = await open(390, 844, true);
    page.on("dialog", (d: any) => void d.accept("ui-branch"));
    git("add", "-A"); git("commit", "-qm", "wip");
    writeFileSync(join(repo, "r.txt"), "revert me" + NL); git("add", "r.txt"); git("commit", "-qm", "add r.txt");
    const rHash = gitout("rev-parse", "HEAD");
    await go(page, `${base}/git?g=history&view=commit&hash=${rHash}`); await page.waitForSelector(".commitactions");
    await clickText(page, /^Revert$/);
    ok(!existsSync(join(repo, "r.txt")) && /^Revert/.test(gitout("log", "-1", "--format=%s")), "Revert button: undone by a new Revert commit");
    git("checkout", "-q", "-b", "pickbranch"); writeFileSync(join(repo, "p.txt"), "picked" + NL); git("add", "p.txt"); git("commit", "-qm", "add p.txt");
    const pHash = gitout("rev-parse", "HEAD"); git("checkout", "-q", "main");
    await go(page, `${base}/git?g=history&view=commit&hash=${pHash}`); await page.waitForSelector(".commitactions");
    await clickText(page, /^Cherry-pick$/);
    ok(existsSync(join(repo, "p.txt")) && gitout("log", "-1", "--format=%s") === "add p.txt", "Cherry-pick button: applied onto the current branch");
    const head = gitout("rev-parse", "HEAD");
    await go(page, `${base}/git?g=history&view=commit&hash=${head}`); await page.waitForSelector(".commitactions");
    await clickText(page, /^Undo$/);
    ok(gitout("rev-parse", "HEAD") !== head && /A\s+p\.txt/.test(gitout("status", "--short")), "Undo button: HEAD moves back, the changes stay staged");
    await go(page, `${base}/git?g=history&view=commit&hash=${rHash}`); await page.waitForSelector(".commitactions");
    await clickText(page, /^Branch here$/);
    ok(gitout("branch", "--show-current") === "ui-branch" && gitout("rev-parse", "HEAD") === rHash, "Branch here: new branch at that commit, checked out");
    git("checkout", "-q", "main");
    await page.close();
  }

  // ---------- syntax colours in diff lines, with the text exactly as git produced it ----------
  {
    writeFileSync(join(repo, "src", "app.ts"), appLines.join(NL).replace("demo-v2", "demo-v3").replace("serve(port, name)", "serve(port, name, 1)"));
    const page = await open(390, 844, true);
    await go(page, `${base}/git?g=changes&view=diff&mode=working&path=src%2Fapp.ts`, 300);
    await page.waitForSelector(".dl.add"); await sleep(500);
    const dom = await page.evaluate(() => ({ kw: document.querySelectorAll(".dl .dt .tk-k").length, added: [...document.querySelectorAll(".dl.add .dt")].map((e) => e.textContent ?? "") }));
    const diff: string = (await rpc("git.diff", { ws, mode: "working", path: "src/app.ts" })).diff;
    const add = diff.split(NL).filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1));
    ok(dom.kw > 0 && add.length > 0 && JSON.stringify(add) === JSON.stringify(dom.added), "diff syntax: keywords are coloured and every added line's text is exactly what git produced");
    await page.close();
  }

  // ---------- before / after for a changed image ----------
  {
    const pngA = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    writeFileSync(join(repo, "pic.png"), pngA); git("add", "pic.png"); git("commit", "-qm", "add pic");
    writeFileSync(join(repo, "pic.png"), Buffer.concat([pngA, Buffer.from("v2")])); // changed on disk
    writeFileSync(join(repo, "fresh.png"), pngA);                                     // new
    const page = await open(390, 844, true);
    const visit = async (file: string) => {
      await go(page, `${base}/git?g=changes&view=diff&mode=working&path=${encodeURIComponent(file)}`, 300);
      await page.waitForSelector(".imgdiff"); await sleep(1200);
      return page.evaluate(() => ({ badge: document.querySelector(".imgdiff-head .badge")?.textContent ?? "", rendered: [...document.querySelectorAll(".imgdiff img")].filter((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0).length }));
    };
    const changed = await visit("pic.png");
    ok(changed.badge === "changed" && changed.rendered === 2, "image diff: a changed image shows its before and after");
    const added = await visit("fresh.png");
    ok(added.badge === "added" && added.rendered === 1, "image diff: a new image shows only an after");
    git("add", "-A"); git("commit", "-qm", "change pic, add fresh");
    await go(page, `${base}/git?g=history&view=commit&hash=${gitout("rev-parse", "HEAD")}`, 300);
    await page.waitForSelector(".imgdiff", { timeout: 10000 }); await sleep(1500);
    const inCommit = await page.evaluate(() => ({ badges: [...document.querySelectorAll(".imgdiff-head .badge")].map((b) => b.textContent), rendered: [...document.querySelectorAll(".imgdiff img")].filter((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0).length }));
    ok(inCommit.badges.includes("changed") && inCommit.badges.includes("added") && !inCommit.badges.includes("loading") && inCommit.rendered >= 3, "image diff: a commit shows before/after for each image it touched (all load, even with several at once)");
    await page.close();
  }

  // ---------- a markdown file opens as a rendered preview, with its relative images ----------
  {
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs", "guide.md"), ["# Guide", "", "Some **bold** text.", "", "![the pixel](../pixel.png)", ""].join(NL));
    const page = await open(390, 844, true);
    await go(page, `${base}/files?view=file&path=docs%2Fguide.md&dir=docs`, 1500);
    ok(await page.evaluate(() => !!document.querySelector(".viewbody .md h3") && !!document.querySelector(".viewbody .md strong")), "markdown preview: a .md file opens rendered");
    await page.waitForFunction(() => !!document.querySelector(".viewbody .md-imgbtn img"), { timeout: 8000 }).catch(() => {});
    ok(await page.evaluate(() => { const i = document.querySelector(".viewbody .md-imgbtn img") as HTMLImageElement | null; return !!i && i.complete && i.naturalWidth > 0; }), "markdown preview: its relative image is found and shown");
    await page.evaluate(() => { [...document.querySelectorAll(".ide-mdbar .seg button")].find((b) => b.textContent === "Source")!.click(); });
    await sleep(400);
    ok(await page.evaluate(() => !document.querySelector(".viewbody .md") && !!document.querySelector(".viewbody .cm-line")), "markdown preview: Source shows the numbered lines");
    await page.close();
  }

  // ---------- code viewer and keyboard (desktop) ----------
  {
    const long = Array.from({ length: 400 }, (_, i) => (i === 300 ? "const NEEDLE_HERE = 42;" : `// filler line ${i}`)).join(NL) + NL;
    writeFileSync(join(repo, "long.ts"), long); git("add", "long.ts"); git("commit", "-qm", "long file");
    const page = await open(1360, 860, false);
    await go(page, `${base}/files?dir=src`); await page.waitForSelector("input[type=search]");
    await page.keyboard.press("/");
    ok(await page.evaluate(() => document.activeElement?.getAttribute("type") === "search"), "desktop: '/' focuses the search box");
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await go(page, `${base}/files?view=file&path=src%2Fapp.ts&dir=src`); await page.waitForSelector(".viewer");
    await page.keyboard.press("Escape"); await sleep(500);
    ok(!/view=file/.test(page.url()) && /dir=src/.test(page.url()), "desktop: Escape closes the file and stays in the folder");
    await go(page, `${base}/files?view=file&path=long.ts&line=301`, 1200);
    const r = await page.evaluate(() => { const e = document.querySelector(".cm-target-line"); const b = e?.getBoundingClientRect(); return { text: e?.textContent ?? "", ok: !!b && b.top >= 0 && b.bottom <= innerHeight }; });
    ok(/NEEDLE_HERE/.test(r.text) && r.ok, "desktop: a link with line=301 scrolls to and highlights that line");
    await page.evaluate(() => { ([...document.querySelectorAll(".cm-lineNumbers .cm-gutterElement")].find((b) => b.textContent?.trim() === "300") as HTMLElement)!.click(); });
    await sleep(400);
    ok(/line=300/.test(page.url()), "desktop: tapping a line number puts it in the address");
    await page.close();
  }

  // ---------- commit & push: offered only with a tracked upstream, never with amend; a failed push leaves the commit and says why ----------
  {
    git("checkout", "-q", "main"); git("add", "-A"); git("commit", "-qm", "baseline for commit-and-push");
    git("remote", "add", "origin", "https://invalid.invalid/none.git"); // unreachable on purpose: the push must fail fast
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("config", "branch.main.remote", "origin"); git("config", "branch.main.merge", "refs/heads/main");
    writeFileSync(join(repo, "feature.txt"), "new work" + NL);
    const page = await open(390, 844, true);
    await go(page, `${base}/git?g=changes`, 1000);
    await page.waitForSelector(".commitbar");
    const labels = () => page.evaluate(() => [...document.querySelectorAll(".commitbtns button")].map((b) => b.textContent ?? ""));
    ok((await labels()).some((t) => /Commit & push/.test(t)), "commit & push: offered when the branch tracks a remote branch");
    await page.evaluate(() => { document.querySelector<HTMLButtonElement>('.frow button.check[aria-label^="Stage"]')!.click(); });
    await sleep(900);
    await page.type(".commitbar textarea", "Add feature"); await sleep(200);
    await page.evaluate(() => document.querySelector<HTMLInputElement>(".inline-check input")!.click()); await sleep(300);
    ok(!(await labels()).some((t) => /Commit & push/.test(t)), "commit & push: hidden while 'Amend' is ticked");
    await page.evaluate(() => document.querySelector<HTMLInputElement>(".inline-check input")!.click()); await sleep(300);
    const before = Number(gitout("rev-list", "--count", "HEAD"));
    await page.evaluate(() => { [...document.querySelectorAll(".commitbtns button")].find((x) => /Commit & push/.test(x.textContent ?? ""))!.click(); });
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) { for (const t of (await page.$$eval(".toast", (e: Element[]) => e.map((x) => x.textContent ?? ""))) as string[]) seen.add(t); await sleep(150); }
    ok(Number(gitout("rev-list", "--count", "HEAD")) === before + 1 && gitout("log", "-1", "--format=%s") === "Add feature", "commit & push: the commit is made");
    ok([...seen].some((t) => /Could not resolve host|unable to access/.test(t)), "commit & push: the failed push is reported with git's reason");
    await page.close();
  }
  // ---------- git changes: optional folder tree, and a discard button beside stage on every changed file ----------
  {
    const tracked = gitout("ls-files").split("\n").map((f: string) => f.trim()).filter((f) => f.includes("/"));
    const nested = tracked[0]!; const dir = nested.slice(0, nested.lastIndexOf("/"));
    writeFileSync(join(repo, nested), readFileSync(join(repo, nested), "utf8") + "// edited by the ui check" + NL);
    const page = await open(390, 844, true);
    page.on("dialog", (d: any) => void d.accept());
    await go(page, `${base}/git?g=changes`, 1000);
    await page.waitForSelector(".frow");
    ok((await page.$$(".frow .fdiscard")).length > 0, "git changes: a changed file has a discard button beside stage");
    ok((await page.$$('.section .frow:has(button[aria-label^="Discard"]) button[aria-label^="Stage"]')).length > 0, "git changes: the discard button sits on the same row as stage");
    await page.evaluate(() => { [...document.querySelectorAll(".fview .seg button")].find((b) => b.textContent === "Tree")!.click(); });
    await sleep(300);
    ok((await page.$$(".fdirrow")).length > 0 && (await page.$eval(".fdirrow", (e: Element) => e.textContent ?? "")).includes(dir.split("/")[0]!), "git changes: the tree shows folders");
    await page.evaluate(() => document.querySelector<HTMLButtonElement>(".fdirrow .fmain")!.click()); await sleep(200);
    ok((await page.$eval(".fdirrow .fmain", (e: Element) => e.getAttribute("aria-expanded"))) === "false", "git changes: a folder collapses");
    await page.evaluate(() => document.querySelector<HTMLButtonElement>(".fdirrow .fmain")!.click()); await sleep(200);
    ok(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), "git changes: the tree has no sideways scrolling on a phone");
    await page.reload({ waitUntil: "networkidle0" }); await sleep(600);
    ok((await page.$$(".fdirrow")).length > 0, "git changes: the tree choice is remembered");
    await page.evaluate((n: string) => { document.querySelector<HTMLButtonElement>(`.fdiscard[aria-label="Discard changes to ${n}"]`)!.click(); }, nested);
    await sleep(1200);
    ok(!gitout("status", "--porcelain", "--", nested).trim(), "git changes: discard reverts that file");
    await page.close();
  }
  // ---------- an image bigger than one websocket message (here 3.5 MB; a PNG decoder ignores what follows IEND) still previews ----------
  {
    const px = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    writeFileSync(join(repo, "bigshot.png"), Buffer.concat([px, Buffer.alloc(3_500_000, 7)]));
    const page = await open(390, 844, true);
    await go(page, `${base}/files?view=file&path=bigshot.png`, 2500);
    ok(await page.evaluate(() => { const i = document.querySelector("img"); return !!i && i.complete && i.naturalWidth > 0 && !document.body.innerText.includes("too large"); }), "a 3.5 MB image previews (sent in pieces)");
    await page.close();
  }

  // ---------- quick switcher: Ctrl+K on desktop, the Search button on a phone; jumps to tabs and finds files inside a workspace ----------
  {
    const page = await open(1360, 860, false);
    await go(page, `${base}/files`, 1000);
    await page.keyboard.down("Control"); await page.keyboard.press("k"); await page.keyboard.up("Control");
    await page.waitForSelector(".palette input"); await sleep(900);
    ok(await page.$eval(".palette input", (e: Element) => document.activeElement === e), "quick switcher: Ctrl+K opens it with the search box focused");
    await page.type(".palette input", "git"); await sleep(300);
    ok((await page.$$eval(".palette .suggest-opt", (els: Element[]) => els.map((e) => e.textContent ?? ""))).some((t: string) => /^Git/.test(t)), "quick switcher: it offers the Git tab of this workspace");
    await page.keyboard.press("Enter"); await sleep(700);
    ok(/\/git/.test(page.url()) && !(await page.$(".palette")), "quick switcher: Enter jumps there and closes it");
    await page.keyboard.down("Control"); await page.keyboard.press("k"); await page.keyboard.up("Control");
    await page.waitForSelector(".palette input"); await sleep(900);
    ok(!!(await page.$(".palette-group")) && /^Git/.test(await page.$eval(".palette .suggest-opt", (e: Element) => e.textContent ?? "")), "quick switcher: with nothing typed it lists what you opened last");
    await page.type(".palette input", "pixel"); await sleep(900);
    ok((await page.$$eval(".palette .suggest-opt", (els: Element[]) => els.map((e) => e.textContent ?? ""))).some((t: string) => /pixel\.png/.test(t)), "quick switcher: inside a workspace it finds files by name");
    await page.keyboard.press("Escape"); await sleep(300);
    ok(!(await page.$(".palette")), "quick switcher: Escape closes it");
    await page.close();
    // keyboard shortcuts: "g" then a letter, and "/" for the switcher; never while typing
    const kb = await open(1360, 860, false);
    await go(kb, `${base}/files`, 1000);
    await kb.keyboard.press("g"); await kb.keyboard.press("g"); await sleep(500);
    ok(/\/git/.test(kb.url()), "shortcuts: g then g opens the Git tab");
    await kb.keyboard.press("g"); await kb.keyboard.press("a"); await sleep(500);
    ok(/\/agent/.test(kb.url()), "shortcuts: g then a opens the Agent tab");
    await kb.keyboard.press("g"); await kb.keyboard.press("f"); await sleep(500);
    ok(/\/files/.test(kb.url()), "shortcuts: g then f opens the Files tab");
    await go(kb, `${base}/git`, 1000);
    await kb.keyboard.press("/"); await sleep(400);
    ok(!!(await kb.$(".palette")), "shortcuts: / opens the quick switcher");
    await kb.keyboard.press("Escape"); await sleep(300);
    await go(kb, `${base}/agent`, 1000);
    await kb.click("textarea"); await kb.keyboard.press("g"); await kb.keyboard.press("g"); await sleep(400);
    ok(/\/agent/.test(kb.url()) && (await kb.$eval("textarea", (e: any) => e.value as string)) === "gg", "shortcuts: typing in a text box never triggers them");
    await kb.close();
    const phone = await open(390, 844, true);
    await go(phone, `${base}/files`, 1000);
    await phone.evaluate(() => document.querySelector<HTMLButtonElement>(".nav-search")!.click());
    await phone.waitForSelector(".palette input"); await sleep(600);
    ok(!(await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)) && (await phone.$$(".palette .suggest-opt")).length > 0, "quick switcher: the Search button opens it on a phone, without sideways scrolling");
    await phone.close();
  }

  // ---------- one agent at a time: the other mode says what holds the agent and links to it (kept last: it leaves a slow reply running) ----------
  {
    const page = await open(320, 640, true);
    await go(page, `${base}/agent?new=1`, 1200);
    await page.waitForSelector("textarea");
    await page.click("textarea"); await page.type("textarea", "SLOW busy check");
    await page.click(".composer-send"); await sleep(1500);
    await go(page, `${base}/agent/continuous`, 2000); // switching mode re-reads what holds the agent (no waiting for a poll)
    const link = await page.$eval(".agent-busy", (e: Element) => ({ tag: e.tagName, href: e.getAttribute("href") ?? "", text: e.textContent ?? "" })).catch(() => null);
    ok(!!link && link.tag === "A" && /\/agent\/chat$/.test(link.href) && /chat/.test(link.text), `busy agent: continuous mode links to the chat that holds the agent (${JSON.stringify(link)})`);
    ok(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), "busy agent: the notice fits a 320px phone");
    await page.close();
  }
} catch (e) { results.push("FAIL exception " + (e as Error).message); }
finally {
  await browser.close();
  dashboard.close();
  for (const p of procs) { try { p.kill(); } catch { /* already gone */ } }
  await sleep(300);
  console.log(results.join(NL));
  const failed = results.filter((l) => l.startsWith("FAIL")).length;
  console.log(`${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
