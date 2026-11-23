import { expect, test } from "bun:test";
import { diskSize, share, worktreeVerdict } from "./storagemodel.ts";

const tree = (o: Partial<Parameters<typeof worktreeVerdict>[0]>) => ({ token: "3-aaaaaaaaaaaaaaaa", canDelete: true, bytes: 1, run: { state: "paused" }, patch: { state: "pending" }, ...o });

test("a worktree in use can never be freed, whatever else is true", () => {
  expect(worktreeVerdict(tree({ canDelete: false, deleteBlockReason: "The run is active. Pause or stop it first." }))).toEqual({ free: false, why: "The run is active. Pause or stop it first." });
  expect(worktreeVerdict(tree({ canDelete: false, run: undefined })).free).toBe(false);
});

test("every idle worktree can be freed, with the reason in words", () => {
  expect(worktreeVerdict(tree({ run: undefined, patch: undefined })).why).toMatch(/run was deleted/);
  expect(worktreeVerdict(tree({ token: "approved-aaaaaaaaaaaaaaaa" })).why).toMatch(/approving/);
  expect(worktreeVerdict(tree({ patch: undefined })).why).toMatch(/No saved patch/);
  expect(worktreeVerdict(tree({ patch: { state: "approved" } })).why).toMatch(/approved/);
  expect(worktreeVerdict(tree({ patch: { state: "rejected" } })).why).toMatch(/rejected/);
  expect(worktreeVerdict(tree({ run: { state: "stopped" } })).why).toMatch(/ended/);
  expect(worktreeVerdict(tree({})).why).toMatch(/recreates/);
  expect(worktreeVerdict(tree({})).free).toBe(true);
});

test("sizes and bar shares", () => {
  expect(diskSize(512)).toBe("512 B");
  expect(diskSize(1536)).toBe("1.5 KB");
  expect(diskSize(250 * 1024 * 1024)).toBe("250 MB");
  expect(share(0, 100)).toBe("0%");
  expect(share(1, 10_000)).toBe("1.50%"); // tiny but visible
  expect(share(50, 100)).toBe("50.00%");
});
