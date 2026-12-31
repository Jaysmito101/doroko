import { expect, test } from "bun:test";
import { inApp, linkedChat } from "./router.ts";

test("links to this app are told from others, and the chat they lead to is found", () => {
  const page = "https://doroko.example/", id = "f2a211069459a268";
  expect(inApp(`${page}#/c/dev/doroko-channels/${id}`, page)).toBe(`#/c/dev/doroko-channels/${id}`);
  expect(linkedChat(`${page}#/c/my%20dev/doroko-channels/${id}`, page)).toEqual({ dev: "my dev", id });
  for (const x of [`https://doroko.example.evil.com/#/c/d/w/${id}`, `https://other.example/#/c/d/w/${id}`, `${page}api/x`, page]) expect(inApp(x, page)).toBeUndefined();
  for (const x of [`#/c/d/w/${id}?m=1`, `#/c/%/w/${id}`, "#/calendar", "#/c/d/w/short"]) expect(linkedChat(page + x, page)).toBeUndefined();
});
