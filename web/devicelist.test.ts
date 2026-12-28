import { expect, test } from "bun:test";
import { differs, mergeDevices, type Told } from "./devicelist.ts";

const told: Told[] = [
  { id: "a", own: "PC", alias: "Desk", group: "Home", favorite: false, os: "win32", arch: "x64", version: "2.0.0", protocol: 9, seen: 500, online: true },
  { id: "b", own: "server", favorite: true, os: "linux", arch: "x64", version: "1.0.0", protocol: 8, seen: 400, online: false },
];
test("names, groups and last seen come from the devices; a connected device's version from the server, which heard it first", () => {
  const got = mergeDevices([{ id: "a", name: "PC", online: true, version: "2.0.1", last_seen: 0 }, { id: "b", name: "renamed", online: false, version: "0.9.0", last_seen: 0 }, { id: "new", name: "new", online: false, last_seen: 3 }], told, true, 1000);
  expect(got.map((d) => d.id)).toEqual(["b", "a", "new"]); // the favorite first
  expect(got[1]).toMatchObject({ name: "Desk", own: "PC", alias: "Desk", group: "Home", version: "2.0.1", last_seen: 1000, shared: true });
  expect(got[0]).toMatchObject({ name: "renamed", version: "1.0.0", last_seen: 400 });
  expect(got[2]).toEqual({ id: "new", name: "new", online: false, last_seen: 3 }); // not authorized yet: only the server knows it
});
test("a device the server removed is not listed; without the server, one this browser never saw is", () => {
  expect(mergeDevices([], told, true)).toEqual([]);
  expect(mergeDevices([{ id: "a", name: "PC", online: false, version: "1.9.0" }], told, false, 1000)).toMatchObject([{ id: "b", online: false }, { id: "a", version: "2.0.0" }]);
});
test("a name that was taken away again is gone", () => {
  const [d] = mergeDevices([{ id: "b", name: "Attic", own: "renamed", alias: "Attic", group: "Old", online: false }], [told[1]!], false);
  expect(d).toMatchObject({ name: "renamed" }); expect(d!.alias).toBeUndefined(); expect(d!.group).toBeUndefined();
});
test("a later beat alone is no reason to load a list again", () => {
  expect(differs(told, told.map((t) => ({ ...t, seen: 900, online: false })))).toBe(false);
  expect(differs(told, told.map((t) => ({ ...t, alias: "x" })))).toBe(true);
});
