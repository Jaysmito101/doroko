import { describe, expect, test } from "bun:test";
import { titleFromExplanation as t } from "./patchtitle.ts";

describe("naming a patch from its explanation", () => {
  test("the first heading is the title", () => {
    expect(t("# Add retry with backoff to the sync client\n\nThe client gave up on the first error.")).toBe("Add retry with backoff to the sync client");
    expect(t("## Fix off-by-one in pagination ##\nBody")).toBe("Fix off-by-one in pagination");
  });
  test("markdown noise is removed from the title", () => {
    expect(t("# Make `parseDiff` handle **renames** [see #12](https://x.example)\n")).toBe("Make parseDiff handle renames see #12");
    expect(t("# ![logo](a.png) Replace the logo\n")).toBe("Replace the logo");
  });
  test("a generic heading is skipped in favour of a more specific one", () => {
    expect(t("# Summary\n## Cache the device list for faster page loads\nDetails")).toBe("Cache the device list for faster page loads");
  });
  test("with no heading, the first sentence of the first paragraph", () => {
    expect(t("This removes the duplicate fetch on the files tab. It also tidies the loader.\n\nMore.")).toBe("This removes the duplicate fetch on the files tab");
  });
  test("with only a generic heading, the first sentence after it", () => {
    expect(t("# Explanation\n\nGuards against an empty branch name when creating a branch. Tests added.")).toBe("Guards against an empty branch name when creating a branch");
  });
  test("code fences, tables and rules are never taken as a title", () => {
    expect(t("```\n# not a title\n```\n\nReal sentence about the change here.")).toBe("Real sentence about the change here");
    expect(t("| a | b |\n|---|---|\n\nThe real description starts here.")).toBe("The real description starts here");
  });
  test("long titles are cut at a word, with an ellipsis, within the limit", () => {
    const long = "Rework the whole authentication flow so that sessions, tokens, recovery codes and device approvals share one code path";
    const r = t("# " + long)!;
    expect(r.length).toBeLessThanOrEqual(90);
    expect(r.endsWith("…")).toBe(true);
    expect(long.startsWith(r.slice(0, -1).trimEnd())).toBe(true);
  });
  test("nothing usable gives null, control characters are flattened", () => {
    expect(t("")).toBeNull();
    expect(t("   \n\n")).toBeNull();
    expect(t("# \n")).toBeNull();
    expect(t("# Tidy\u0007up\u001b[31m the loader\n")).toBe("Tidy up [31m the loader");
  });
});
