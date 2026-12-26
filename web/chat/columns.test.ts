import { expect, test } from "bun:test";
import { closed, dragged, fitColumns, keep, opened, parsePath, placed, type Kept } from "./columns.ts";
const M = "0".repeat(16), [A, B, C, D, E] = ["a", "b", "c", "d", "e"].map((x) => x.repeat(16)) as [string, string, string, string, string];

test("a thread opened in a column gets the next one, and switching brings each branch back", () => {
  const kept: Kept = new Map(), go = (p: string[]) => { keep(kept, M, p); return p; };
  let p = go(opened(kept, M, [], A, M)); p = go(opened(kept, M, p, B, A)); p = go(opened(kept, M, p, C, B));
  expect(p).toEqual([A, B, C]);
  p = go(opened(kept, M, p, D, M)); expect(p).toEqual([D]); // the conversation switched to another tree
  p = go(opened(kept, M, p, E, D)); expect(p).toEqual([D, E]);
  p = go(opened(kept, M, p, A, M)); expect(p).toEqual([A, B, C]);
  expect(opened(kept, M, p, D, M)).toEqual([D, E]);
  expect(opened(kept, M, p, B, A)).toBe(p); // already open
});
test("closing a column closes what came from it, and that alone is forgotten", () => {
  const kept: Kept = new Map(); keep(kept, M, [A, B, C]);
  const p = closed(kept, M, [A, B, C], B); expect(p).toEqual([A]);
  expect(opened(kept, M, [], A, M)).toEqual([A]); expect(opened(kept, M, p, B, A)).toEqual([A, B, C]);
});
test("a bare link to a deep thread finds its place", () => {
  expect(parsePath(`${C}.x.${M}.${C}`, M)).toEqual([C]); expect(parsePath(null, M)).toEqual([]);
  let p = placed(M, [C], C, B); p = placed(M, p, B, A); p = placed(M, p, A, M); expect(p).toEqual([A, B, C]);
  expect(placed(M, p, C, B)).toBe(p); expect(placed(M, [A, C], C, B)).toEqual([B, C]); expect(placed(M, [A, D, C], C, A)).toEqual([A, C]);
});
test("columns share the room, keep a usable width, and scroll when there is not enough", () => {
  expect(fitColumns(1400, 1)).toEqual({ widths: [672], view: 672 });
  const three = fitColumns(1600, 3); expect(three.view).toBeLessThanOrEqual(1240); expect(Math.min(...three.widths)).toBeGreaterThanOrEqual(320);
  expect(fitColumns(1100, 3)).toEqual({ widths: [320, 320, 320], view: 740 });
  expect(fitColumns(1400, 2, [900, 400]).view).toBeLessThanOrEqual(1040);
  expect(dragged([500, 500], 1, 100, 1040)).toEqual([400, 600]); expect(dragged([500, 500], 1, 900, 1040)).toEqual([320, 680]);
  expect(dragged([500, 500], 0, 100, 1040)).toEqual([540, 500]); expect(dragged([500, 500], 0, -900, 1040)).toEqual([320, 500]);
});
