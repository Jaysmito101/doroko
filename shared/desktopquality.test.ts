import { describe, expect, test } from "bun:test";
import { QualityController, TIERS, parseCtl, parseCtlReply } from "./desktopquality.ts";

const GOOD = { loss: 0, fps: 30, kbps: 3000 }, BAD = { loss: 8, fps: 12, kbps: 900 };

describe("desktop quality controller", () => {
  test("steps down after two bad samples, not one", () => {
    const q = new QualityController(0); let t = 100_000;
    expect(q.feed(BAD, t += 2000)).toBeNull();
    expect(q.feed(BAD, t += 2000)).toBe(1);
  });
  test("a terrible link drops two steps at once", () => {
    const q = new QualityController(0);
    expect(q.feed({ loss: 30, fps: 3, kbps: 100 }, 100_000)).toBe(2);
  });
  test("climbs only after a long clean stretch, one step at a time", () => {
    const q = new QualityController(3); let t = 100_000, out: (number | null)[] = [];
    for (let i = 0; i < 8; i++) out.push(q.feed(GOOD, t += 2000));
    expect(out.slice(0, 7).every((x) => x === null)).toBe(true);
    expect(out[7]).toBe(2);
  });
  test("a failed climb waits twice as long before trying again", () => {
    const q = new QualityController(2); let t = 100_000;
    for (let i = 0; i < 8; i++) q.feed(GOOD, t += 2000); // up to 1
    expect(q.tier).toBe(1);
    q.feed(BAD, t += 7000); q.feed(BAD, t += 2000); // back down to 2
    expect(q.tier).toBe(2);
    let ups = 0; for (let i = 0; i < 15; i++) if (q.feed(GOOD, t += 2000) === 1) ups++;
    expect(ups).toBe(0);
    expect(q.feed(GOOD, t += 2000)).toBe(1); // 16th clean sample
  });
  test("never goes past either end", () => {
    const low = new QualityController(TIERS.length - 1), high = new QualityController(0);
    expect(low.feed({ loss: 50, fps: 1, kbps: 1 }, 100_000)).toBeNull();
    let t = 100_000; for (let i = 0; i < 40; i++) expect(high.feed(GOOD, t += 2000)).toBeNull();
  });
  test("the ladder reaches very low presets, and a slow one is judged by loss, not by a few frames", () => {
    expect(TIERS.at(-1)!.kbps).toBeLessThanOrEqual(40);
    expect(TIERS.every((t, i) => i === 0 || (t.kbps < TIERS[i - 1]!.kbps && t.maxWidth <= TIERS[i - 1]!.maxWidth && t.fps <= TIERS[i - 1]!.fps))).toBe(true);
    const crawl = new QualityController(TIERS.length - 1); let t = 100_000;
    for (let i = 0; i < 6; i++) expect(crawl.feed({ loss: 0, fps: 1, kbps: 30 }, t += 2000)).toBeNull(); // 1 fps measured over 2 s is normal at 2 fps
    const ultra = new QualityController(TIERS.length - 2);
    ultra.feed({ loss: 9, fps: 5, kbps: 60 }, 100_000);
    expect(ultra.feed({ loss: 9, fps: 5, kbps: 60 }, 102_000)).toBe(TIERS.length - 1);
  });
  test("a pinned preset ignores measurements until auto is chosen again", () => {
    const q = new QualityController(1);
    expect(q.set(4)).toBe(4);
    expect(q.feed(BAD, 100_000)).toBeNull(); expect(q.feed(BAD, 110_000)).toBeNull();
    q.set("auto");
    expect(q.manual).toBeNull();
  });
  test("a static picture that sends fewer frames is not mistaken for a bad link while loss is zero and fps holds", () => {
    const q = new QualityController(0); let t = 100_000;
    for (let i = 0; i < 6; i++) expect(q.feed({ loss: 0, fps: 29, kbps: 20 }, t += 2000)).toBeNull();
  });
});

describe("control messages", () => {
  test("accepts only well-formed quality and stats", () => {
    expect(parseCtl('{"t":"quality","level":"auto"}')).toEqual({ t: "quality", level: "auto" });
    expect(parseCtl('{"t":"quality","level":3}')).toEqual({ t: "quality", level: 3 });
    expect(parseCtl('{"t":"stats","loss":1.5,"fps":29,"kbps":2400}')).toEqual({ t: "stats", loss: 1.5, fps: 29, kbps: 2400 });
    for (const bad of ['{"t":"quality","level":9}', '{"t":"quality","level":1.5}', '{"t":"quality","level":"max"}', '{"t":"stats","loss":-1,"fps":1,"kbps":1}',
      '{"t":"stats","loss":"x","fps":1,"kbps":1}', '{"t":"move","x":1,"y":1}', "nope", "x".repeat(400)]) expect(parseCtl(bad)).toBeNull();
    expect(parseCtl(5)).toBeNull();
  });
  test("replies are checked on the way back too", () => {
    expect(parseCtlReply('{"t":"quality","tier":2,"auto":true,"encoder":"nvenc"}')).toEqual({ t: "quality", tier: 2, auto: true, encoder: "nvenc" });
    expect(parseCtlReply('{"t":"quality","tier":9,"auto":true,"encoder":"x"}')).toBeNull();
  });
});
