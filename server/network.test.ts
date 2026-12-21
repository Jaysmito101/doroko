import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDashMsg } from "../shared/protocol.ts";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-map-"));
const { openDash, closeDash, connectedBrowsers } = await import("./live.ts");

test("network reports group tabs by authenticated key and disappear on close", () => {
  const tab = (userId: string, principalId: string, dev: string) => ({
    readyState: 1, data: { userId, principalId, e2e: {}, subs: new Set(),
      network: { name: "Laptop", routes: [{ dev, kind: "direct" }] } },
  } as unknown as Parameters<typeof openDash>[0]);
  const first = tab("owner", "a", "one");
  const tabs = [first, tab("owner", "a", "two"), tab("owner", "b", "three"), tab("other", "c", "four")];
  try {
    tabs.forEach(openDash);
    const browsers = connectedBrowsers("owner", "a");
    expect(browsers).toHaveLength(2);
    expect(browsers[0]).toMatchObject({ id: "a", current: true, tabs: 2, name: "Laptop" });
    expect(browsers[1]?.current).toBe(false);
    expect(browsers[0]?.routes.map(r => r.dev)).toEqual(["one", "two"]);
    closeDash(first);
    expect(connectedBrowsers("owner", "a")[0]?.routes.map(r => r.dev)).toEqual(["two"]);
  } finally { tabs.forEach(closeDash); }
});

test("network reports accept only bounded routes and ignore claimed identity", () => {
  const parse = (routes: unknown[]) => parseDashMsg(JSON.stringify({ t: "network", name: "Home", principalId: "fake", routes }));
  expect(parse([])).toEqual({ t: "network", name: "Home", routes: [] });
  expect(parse([{ dev: "one", kind: "unknown" }])).toBeNull();
  expect(parse(Array(129).fill({ dev: "one", kind: "direct" }))).toBeNull();
});
