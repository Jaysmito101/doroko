import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { validateRpc } from "../shared/rpc.ts";
import * as procs from "./procs.ts";

const bun = process.platform === "win32" ? `& '${process.execPath}'` : `'${process.execPath}'`;
const run = (js: string) => procs.start({ owner: "test:follow", cwd: tmpdir(), command: `${bun} -e "${js}"` });

test("output is followed live: lines arrive as they are printed, once each, and the end is told", async () => {
  const p = run("for(let i=0;i<5;i++){console.log('line '+i);await Bun.sleep(300)}");
  let after = 0, rev = -1, done = false, answers = 0; const got: string[] = [], at: number[] = [];
  for (const end = Date.now() + 15_000; !done && Date.now() < end; answers++) {
    const r = await procs.follow(p, { after, rev, wait: 5000, tail: 100 });
    for (const [, , t] of r.rows) { got.push(t); at.push(Date.now()); }
    ({ last: after, rev, done } = r);
  }
  expect(done).toBe(true);
  expect(got).toEqual([0, 1, 2, 3, 4].map((i) => `line ${i}`));
  expect(at[4]! - at[0]!).toBeGreaterThan(600); // spread out as printed, not all at the end
  expect(answers).toBeLessThan(15); // it waits; it does not spin
}, 20_000);

test("a progress bar shows its latest state and ends as one line; nothing new: it answers when the wait is over", async () => {
  const p = run("process.stdout.write('10%');await Bun.sleep(400);process.stdout.write(String.fromCharCode(13)+'60%');await Bun.sleep(1500);process.stdout.write(String.fromCharCode(13)+'done'+String.fromCharCode(10));await Bun.sleep(1500)");
  let r = await procs.follow(p, { after: 0, rev: -1, wait: 0, tail: 100 });
  const seen = new Set<string>();
  for (const end = Date.now() + 15_000; !r.rows.length && Date.now() < end;) { r = await procs.follow(p, { after: 0, rev: r.rev, wait: 5000, tail: 100 }); if (r.partial) seen.add(r.partial); }
  expect(seen.has("60%")).toBe(true);
  expect(r.rows.map((x) => x[2])).toEqual(["done"]);
  const t = Date.now(), idle = await procs.follow(p, { after: r.last, rev: r.rev, wait: 300, tail: 100 });
  expect(idle.rows).toEqual([]); expect(Date.now() - t).toBeGreaterThanOrEqual(280); expect(Date.now() - t).toBeLessThan(1200);
  procs.stopAll("test:follow");
}, 20_000);

test("carriage returns, tails and the request's shape", () => {
  expect(procs.lastDrawn("a\rb\rc")).toBe("c"); expect(procs.lastDrawn("abc\r")).toBe("abc"); expect(procs.lastDrawn("")).toBe(""); expect(procs.lastDrawn("\r\r")).toBe("");
  const id = "a".repeat(16);
  expect(validateRpc("chat.process.logs", { thread: id, id })).toEqual({ thread: id, id, tail: 200 });
  expect(validateRpc("chat.process.logs", { thread: id, id, after: 3, rev: 9, wait: 12_000 })).toEqual({ thread: id, id, tail: 200, after: 3, rev: 9, wait: 12_000 });
  expect(validateRpc("chat.process.logs", { thread: id, id, wait: 60_000 })).toBeNull();
});
