import { expect, test } from "bun:test";
import { machineHash, rawMachineId } from "./hwid.ts";

test("the machine hash is stable, salted per server and per install folder, and never the raw id", () => {
  const a = machineHash("https://a.example", "4c4c4544-0042-4b10-8031-b4c04f4a3233", "/home/u/.config/doroko");
  expect(a).toMatch(/^[0-9a-f]{64}$/);
  expect(machineHash("https://a.example/some/path", "4C4C4544-0042-4B10-8031-B4C04F4A3233 ", "/home/u/.config/doroko")).toBe(a); // origin only; id case/space-insensitive
  expect(machineHash("https://b.example", "4c4c4544-0042-4b10-8031-b4c04f4a3233", "/home/u/.config/doroko")).not.toBe(a);
  expect(machineHash("https://a.example", "4c4c4544-0042-4b10-8031-b4c04f4a3233", "/home/v/.config/doroko")).not.toBe(a);
  expect(machineHash("https://a.example", "00000000-0042-4b10-8031-b4c04f4a3233", "/home/u/.config/doroko")).not.toBe(a);
  expect(a).not.toContain("4c4c4544");
  expect(machineHash("https://a.example", "", "/x")).toBe(""); // no machine id: no hash (the server adds a device, as before)
});

test("this machine's id reads as a plain id or nothing", () => {
  expect(rawMachineId()).toMatch(/^([0-9A-Za-z-]{8,64})?$/);
});
