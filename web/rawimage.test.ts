import { expect, mock, test } from "bun:test";

const file = Buffer.from(Array.from({ length: 5_000_000 }, (_, i) => (i * 31) % 251));
const CHUNK = 3 * 699_050;
const calls: any[] = [];
mock.module("./api.ts", () => ({
  rpc: async (_d: string, _m: string, p: any) => {
    calls.push(p);
    if (p.offset === undefined) return { mime: "image/png", size: file.length, tooLarge: true, data: "" };
    return { mime: "image/png", size: file.length, tooLarge: false, data: file.subarray(p.offset, p.offset + CHUNK).toString("base64") };
  },
}));

test("a large image is fetched in pieces and joined into the exact file", async () => {
  const { loadRawImage } = await import("./rawimage.ts");
  const r = await loadRawImage("d", "w", "shot.png");
  expect(r.tooLarge).toBe(false);
  expect(Buffer.from(r.data, "base64").equals(file)).toBe(true);
  expect(calls.map((c) => c.offset)).toEqual([undefined, 0, CHUNK, 2 * CHUNK]);
});
