import { describe, expect, test } from "bun:test";
import { back, forward, fresh, MAX_HISTORY, remember } from "./history.ts";

describe("message recall", () => {
  test("remember ignores empties and immediate repeats, and keeps only the newest", () => {
    expect(remember([], "  ")).toEqual([]);
    expect(remember(["a"], "a")).toEqual(["a"]);
    expect(remember(["a"], " b ")).toEqual(["a", "b"]);
    expect(remember(["a", "b"], "a")).toEqual(["a", "b", "a"]); // an older repeat is fine
    let l: string[] = []; for (let i = 0; i < MAX_HISTORY + 5; i++) l = remember(l, "m" + i);
    expect(l.length).toBe(MAX_HISTORY); expect(l[l.length - 1]).toBe("m" + (MAX_HISTORY + 4));
  });
  test("up arrow only starts from an empty box and walks back to the oldest", () => {
    const list = ["one", "two", "three"];
    expect(back(list, fresh(), "typing something")).toBeNull();
    expect(back([], fresh(), "")).toBeNull();
    let s = back(list, fresh(), "")!;
    expect(s.text).toBe("three");
    s = back(list, s.r, s.text)!; expect(s.text).toBe("two");
    s = back(list, s.r, s.text)!; expect(s.text).toBe("one");
    s = back(list, s.r, s.text)!; expect(s.text).toBe("one"); // stays at the oldest
  });
  test("down arrow walks forward and ends back at an empty box", () => {
    const list = ["one", "two"];
    expect(forward(list, fresh())).toBeNull(); // nothing to do unless recalling
    let s = back(list, fresh(), "")!; s = back(list, s.r, s.text)!; expect(s.text).toBe("one");
    let f = forward(list, s.r)!; expect(f.text).toBe("two");
    f = forward(list, f.r)!; expect(f.text).toBe(""); expect(f.r.at).toBe(-1);
  });
});
