import { describe, expect, test } from "bun:test";
import { pushPlan } from "./git.ts";

describe("pushPlan", () => {
  test("a tracked branch just pushes", () => {
    expect(pushPlan({ branch: "main", upstream: "origin/main", remotes: ["origin"] })).toEqual({ args: ["push"] });
  });
  test("a new branch is published to the only remote with --set-upstream", () => {
    expect(pushPlan({ branch: "feat/x", upstream: "", remotes: ["github"] })).toEqual({ args: ["push", "--set-upstream", "github", "feat/x"] });
  });
  test("with several remotes, origin wins", () => {
    expect(pushPlan({ branch: "feat", upstream: "", remotes: ["fork", "origin"] })).toEqual({ args: ["push", "--set-upstream", "origin", "feat"] });
  });
  test("ambiguous remotes are refused with guidance", () => {
    const r = pushPlan({ branch: "feat", upstream: "", remotes: ["a", "b"] });
    expect("error" in r && /several remotes/.test(r.error)).toBe(true);
  });
  test("no remote, detached HEAD", () => {
    const none = pushPlan({ branch: "feat", upstream: "", remotes: [] });
    expect("error" in none && /no remote/.test(none.error)).toBe(true);
    const det = pushPlan({ branch: "(detached)", upstream: "", remotes: ["origin"] });
    expect("error" in det && /detached/.test(det.error)).toBe(true);
    expect("error" in pushPlan({ branch: "", upstream: "", remotes: ["origin"] })).toBe(true);
  });
  test("names that could change the meaning of the command never reach git", () => {
    for (const bad of ["-x", "--receive-pack=calc", "+main", "a:b", "a..b", "a b", "tab	here"]) {
      expect("error" in pushPlan({ branch: "feat", upstream: "", remotes: [bad] })).toBe(true);
      expect("error" in pushPlan({ branch: bad, upstream: "", remotes: ["origin"] })).toBe(true);
    }
  });
  test("valid but unusual names are accepted", () => {
    for (const ok of ["feature/ünï", "fix#12", "release@2", "x;y"]) {
      expect(pushPlan({ branch: ok, upstream: "", remotes: ["origin"] })).toEqual({ args: ["push", "--set-upstream", "origin", ok] });
    }
  });
  test("a branch with no commits yet gets guidance, not a raw git error", () => {
    const r = pushPlan({ branch: "main", upstream: "", remotes: ["origin"], hasCommits: false });
    expect("error" in r && /no commits yet/.test(r.error)).toBe(true);
  });
});

describe("status runs", () => {
  test("callers at the same moment share one git run; a change in the workspace makes the next one fresh; a timeout ends the wait", async () => {
    const { mkdtempSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
    const { status, forgetStatus, exec } = await import("./git.ts");
    const dir = mkdtempSync(join(tmpdir(), "doroko-gitstatus-"));
    Bun.spawnSync(["git", "init", "-q", dir]);
    const a = status(dir), b = status(dir);
    expect(a).toBe(b);
    expect((await a).entries).toEqual([]);
    forgetStatus(dir);
    expect(status(dir)).not.toBe(a);
    // a git that cannot finish in time: the call fails within the limit (plus the short grace), it does not hang
    const t = Date.now();
    await expect(exec(dir, ["-c", "alias.slow=!sleep 5", "slow"], { timeout: 300, noRepo: true })).rejects.toThrow(/took longer/);
    expect(Date.now() - t).toBeLessThan(4_000);
  });
});
