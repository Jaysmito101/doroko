import { expect, test } from "bun:test";
import { differs, mergeDevices, type Here, type Listed, type Told } from "./devicelist.ts";

const pk = (c: string) => c.repeat(64);
const told: Told[] = [
  { id: "a", pk: pk("a"), own: "PC", alias: "Desk", group: "Home", favorite: false, os: "win32", arch: "x64", version: "2.0.0", protocol: 9, seen: 500, online: true },
  { id: "b", pk: pk("b"), own: "server", favorite: true, os: "linux", arch: "x64", version: "1.0.0", protocol: 8, seen: 400, online: false },
];
const here = (...devices: Listed[]): Here => ({ latest: "2.0.0", protocol: 9, devices });
const account = (removed: string[] = [], ...devices: { id: string; name: string; pk: string }[]) => ({ devices, removed });
test("names, groups and last seen come from the devices; a connected device's version from itself, by way of the server", () => {
  const got = mergeDevices(here({ id: "a", pk: pk("a"), name: "PC", online: true, version: "2.0.1", protocol: 9 }, { id: "new", pk: pk("e"), name: "new", online: true }), told, account(), 1000);
  expect(got.map((d) => d.id)).toEqual(["b", "a", "new"]); // the favorite first
  expect(got[1]).toMatchObject({ name: "Desk", own: "PC", alias: "Desk", group: "Home", version: "2.0.1", os: "win32", online: true, last_seen: 1000, shared: true, freshness: "ahead" });
  expect(got[0]).toMatchObject({ name: "server", online: false, version: "1.0.0", last_seen: 400, freshness: "outdated", protocolAhead: false });
  expect(got[2]!.shared).toBeUndefined(); // not authorized yet: only the server knows it
});
test("a device only this browser's record knows is listed, one that was removed or left is not", () => {
  const c = { id: "c", name: "nas", pk: pk("c") };
  expect(mergeDevices(here(), told, account([], c)).map((d) => d.id)).toEqual(["b", "a", "c"]);
  expect(mergeDevices(here({ id: "a", pk: pk("a"), name: "PC", online: true }), told, account([pk("a")], c)).map((d) => d.id)).toEqual(["b", "c"]);
  expect(mergeDevices(here(), [{ id: "c", pk: pk("c"), own: "nas", favorite: false, gone: "sig" }], account([], c))).toEqual([]);
  // added again with a new key: what is known of the old one does not hide it
  expect(mergeDevices(here(), [{ id: "c", pk: pk("c"), own: "nas", favorite: false, gone: "sig" }], account([pk("c")], { ...c, pk: pk("d") }))).toMatchObject([{ id: "c", pk: pk("d") }]);
});
test("a later beat alone is no reason to load a list again", () => {
  expect(differs(told, told.map((t) => ({ ...t, seen: 900, online: false })))).toBe(false);
  expect(differs(told, told.map((t) => ({ ...t, alias: "x" })))).toBe(true);
});
