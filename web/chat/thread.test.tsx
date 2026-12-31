import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("channel ThreadPane opens its people picker and sends the selected stable persona ID", () => {
  const ui = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../../scripts/channel-mentions-ui.ts")], { cwd: resolve(import.meta.dir, "../..") });
  const stdout = new TextDecoder().decode(ui.stdout), stderr = new TextDecoder().decode(ui.stderr);
  if (ui.exitCode !== 0) throw new Error(`UI child exited ${ui.exitCode}:\n${stdout}\n${stderr}`);
  expect(stdout).toContain("PASS ThreadPane person picker and channel tag payload");
  expect(stderr).toBe("");
});
