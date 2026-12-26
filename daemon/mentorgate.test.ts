import { expect, test } from "bun:test";
import { mentorGate, verdict } from "./mentorgate.ts";

test("only a clear yes posts a comment as it is; a hint replaces it, and anything else keeps it out", () => {
  expect(verdict({ say: "allow", why: "taste" }, "The answer")).toEqual({ text: "The answer", why: "taste", changed: false });
  expect(verdict({ say: "hint", hint: "What does check 3 compare?" }, "The answer").text).toBe("What does check 3 compare?");
  expect(verdict({ say: "no", why: "They are working it out" }, "The answer")).toEqual({ text: "", why: "They are working it out", changed: true });
  for (const odd of [undefined, null, {}, { say: "hint" }, { say: "yes" }, "allow"]) expect(verdict(odd, "The answer").text).toBe("");
});

test("the mentor is asked once per comment, and a failure keeps it out", async () => {
  const gate = mentorGate(); let asked = 0;
  const ask = async () => { asked++; await Bun.sleep(5); return verdict({ say: "allow" }, "ok"); };
  expect(gate("a", ask)).toBeUndefined(); expect(gate("a", ask)).toBeUndefined();
  await Bun.sleep(30);
  expect(gate("a", ask)?.text).toBe("ok"); expect(asked).toBe(1);
  gate("b", () => Promise.reject(new Error("offline"))); await Bun.sleep(5);
  expect(gate("b", ask)?.text).toBe(""); expect(asked).toBe(1);
});
