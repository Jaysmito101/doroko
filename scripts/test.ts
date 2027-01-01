// The unit tests, each file in a process of its own. Many set up a home and settings before they load the daemon, so in one process they depend on
// the order the files come in, which is another one on Linux. Several run at once, and one that hangs is stopped and named.
//   bun scripts/test.ts [folder or part of a file name ...]     (default: shared daemon web server vscode)
import { availableParallelism } from "node:os";
import { Glob } from "bun";

const want = process.argv.slice(2), all = [...new Glob("{shared,daemon,web,server,vscode}/**/*.test.ts").scanSync(".")].map((f) => f.replaceAll("\\", "/")).sort();
const files = want.length ? all.filter((f) => want.some((w) => f.includes(w.replaceAll("\\", "/")))) : all, left = [...files], failed: string[] = [];
if (!files.length) { console.error("no such tests"); process.exit(1); }
const LIMIT_MS = Number(process.env.DOROKO_TEST_LIMIT_MS) || 180_000;
let passed = 0;
async function next(): Promise<void> {
  for (let f = left.shift(); f; f = left.shift()) {
    const p = Bun.spawn([process.execPath, "test", "--timeout", "20000", "./" + f], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: process.env });
    let late = false;
    const timer = setTimeout(() => { late = true; p.kill("SIGKILL"); }, LIMIT_MS);
    const text = (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])).slice(0, 2).join("");
    clearTimeout(timer);
    const n = Number(/^\s*(\d+) pass$/m.exec(text)?.[1] ?? 0);
    passed += n;
    if (p.exitCode === 0) console.log(`ok   ${f} (${n})`);
    else { failed.push(f); console.log(`FAIL ${f}${late ? ` (still running after ${LIMIT_MS / 1000}s)` : ""}\n${text}`); }
  }
}
await Promise.all(Array.from({ length: Math.max(2, Math.min(6, Math.floor(availableParallelism() / 2))) }, next));
console.log(`${passed} tests passed in ${files.length - failed.length} of ${files.length} files${failed.length ? "; failed: " + failed.join(", ") : ""}`);
process.exit(failed.length ? 1 : 0);
