import { expect, test } from "bun:test";
import type { ContinuousProposal, ContinuousTaskSummary, PatchRevision } from "../shared/continuous.ts";
import { buildReport, crc32, fence, PR_BODY_LIMIT, pullRequestBody, reportZip, safeName, zip, type LoadedAttachment } from "./patchexport.ts";

const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const b64 = (s: string) => btoa(s);
const revision: PatchRevision = {
  revision: 2, createdAt: 1, files: ["src/app.ts"], codeLines: 2, withinLimit: true, summary: "",
  diff: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n-a\n+b\n c\n",
  explanation: "# Reject low ports\n\nIntro with <script>alert(1)</script> and [bad](javascript:alert(1)).\n\n![Retry flow](flow.svg)\n\n```ts\nconst x = 1;\n```\n",
  attachments: [
    { id: "aaaaaaaaaaaaaaaa", name: "flow.svg", mime: "image/svg+xml", size: svg.length, kind: "image", source: "agent" },
    { id: "cccccccccccccccc", name: "extra.png", mime: "image/png", size: 4, kind: "image", source: "agent" },
    { id: "bbbbbbbbbbbbbbbb", name: "test-output.txt", mime: "text/plain", size: 9, kind: "text", source: "agent" },
  ],
  reviewComments: [{ id: "1", file: "src/app.ts", line: 1, side: "after", text: "why b?", createdAt: 1 }],
  feedback: "General review feedback:\nKeep it small",
};
const loaded: LoadedAttachment[] = [
  { att: revision.attachments[0]!, mime: "image/svg+xml", base64: b64(svg) },
  { att: revision.attachments[1]!, mime: "image/png", base64: b64("\x89PNG") },
  { att: revision.attachments[2]!, mime: "text/plain", base64: b64("12 pass\n```\n") },
];
const task = { maxCodeLines: 400, baseBranch: "main" } as ContinuousTaskSummary;
const proposal = { title: "Reject low ports", baseCommit: "0123456789abcdef0123", promptTitle: "Harden startup", state: "pending" } as ContinuousProposal;
const opts = { includeDiff: true, includeNotes: true, stateLabel: "Ready for review" } as const;

test("Markdown with images embedded where the explanation puts them", () => {
  const r = buildReport(task, proposal, revision, loaded, { ...opts, images: "inline" });
  expect(r.markdown.startsWith("# Reject low ports\n")).toBe(true);
  expect(r.markdown.match(/^# /gm)?.length).toBe(1); // the explanation's own title heading is not repeated
  expect(r.markdown).toContain(`![Retry flow](data:image/svg+xml;base64,${b64(svg)})`);
  expect(r.markdown).toContain("## More images"); // an image the explanation does not mention still comes along
  expect(r.markdown).toContain("data:image/png;base64,");
  expect(r.markdown).not.toContain("doroko-image:");
  expect(r.markdown).toContain("````text\n12 pass\n```\n````"); // a note with backticks cannot break out of its block
  expect(r.markdown).toContain("`src/app.ts:1` (after): why b?");
  expect(r.markdown).toContain("Keep it small");
  expect(r.markdown).toContain("```diff\ndiff --git");
  expect(r.markdown).not.toMatch(/Doroko\]\(|#\/d\//); // Doroko is private: an export never links to the dashboard
  expect(r.files).toEqual([]);
});

test("for the .zip, images become files next to the Markdown", () => {
  const r = buildReport(task, proposal, revision, loaded, { ...opts, images: "files", includeDiff: false, includeNotes: false });
  expect(r.markdown).toContain("![Retry flow](images/flow.svg)");
  expect(r.files.map((f) => f.path)).toEqual(["images/flow.svg", "images/extra.png"]);
  expect(r.markdown).not.toContain("## Changes");
  expect(r.markdown).not.toContain("## Notes");
});

test("HTML for docs and email is escaped and only links to the web", () => {
  const r = buildReport(task, proposal, revision, loaded, { ...opts, images: "inline" });
  expect(r.html).not.toContain("<script");
  expect(r.html).toContain("&lt;script&gt;");
  expect(r.html).not.toContain('href="javascript:');
  expect(r.html).toContain(`<img src="data:image/svg+xml;base64,${b64(svg)}" alt="Retry flow"`);
  expect(r.html).toContain("<pre><code>const x = 1;</code></pre>");
});

test("names and fences are safe", () => {
  expect(safeName("../../etc/passwd", "x")).toBe("_.._etc_passwd".replace(/^[.]+/, "") || "x");
  expect(safeName("a:b?.svg", "x")).toBe("a_b_.svg");
  expect(safeName("...", "fallback")).toBe("fallback");
  expect(fence("a ``` b")).toBe("````\na ``` b\n````");
});

test("the zip is a valid archive whose files read back exactly", () => {
  expect(crc32(new TextEncoder().encode("hello"))).toBe(0x3610a686);
  const r = buildReport(task, proposal, revision, loaded, { ...opts, images: "files" });
  const bytes = reportZip(r, revision.diff);
  const view = new DataView(bytes.buffer);
  const end = bytes.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const out: Record<string, Uint8Array> = {};
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const size = view.getUint32(at + 20, true), nameLen = view.getUint16(at + 28, true), local = view.getUint32(at + 42, true), crc = view.getUint32(at + 16, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen));
    const data = bytes.subarray(local + 30 + view.getUint16(local + 26, true), local + 30 + view.getUint16(local + 26, true) + size);
    expect(crc32(data)).toBe(crc);
    out[name] = data;
    at += 46 + nameLen;
  }
  expect(Object.keys(out).sort()).toEqual(["reject-low-ports/images/extra.png", "reject-low-ports/images/flow.svg", "reject-low-ports/reject-low-ports.md", "reject-low-ports/reject-low-ports.patch"]);
  expect(new TextDecoder().decode(out["reject-low-ports/images/flow.svg"])).toBe(svg);
  expect(new TextDecoder().decode(out["reject-low-ports/reject-low-ports.patch"])).toBe(revision.diff);
  expect(zip([]).length).toBe(22);
});

test("with public links, images point at their shared links and nothing is embedded", () => {
  const links = new Map([["aaaaaaaaaaaaaaaa", "https://doroko.example/s/tok1/flow.svg"], ["cccccccccccccccc", "https://doroko.example/s/tok2/extra.png"]]);
  const noBytes = loaded.map((l) => l.att.kind === "image" ? { ...l, base64: "" } : l);
  const r = buildReport(task, proposal, revision, noBytes, { ...opts, images: "links", links });
  expect(r.markdown).toContain("![Retry flow](https://doroko.example/s/tok1/flow.svg)");
  expect(r.markdown).toContain("(https://doroko.example/s/tok2/extra.png)");
  expect(r.markdown).not.toContain("data:image");
  expect(r.html).toContain('<img src="https://doroko.example/s/tok1/flow.svg" alt="Retry flow"');
  expect(r.html).not.toContain("data:image");
  expect(r.files).toEqual([]);
});
test("a pull request body is the export without a title heading, with linked images and the tracker", () => {
  const links = new Map([["aaaaaaaaaaaaaaaa", "https://doroko.example/s/tok1/flow.svg"]]);
  const { body, dropped } = pullRequestBody(task, proposal, revision, loaded, { ...opts, images: "links", links, trackerUrl: "https://doroko.example/t/px.gif" });
  expect(body).not.toMatch(/^# /m);
  expect(body).toContain("![Retry flow](https://doroko.example/s/tok1/flow.svg)");
  expect(body).not.toContain("doroko-image:"); // the image without a link is dropped, never left pointing at Doroko
  expect(body).not.toContain("data:image");
  expect(body).not.toMatch(/record|doroko(?!\.example)/i); // nothing visible about tracking, and no mention of the tool
  expect(body.trimEnd().endsWith("![](https://doroko.example/t/px.gif)")).toBe(true);
  expect(dropped).toEqual([]);
});

test("a pull request body never embeds images, even when asked to", () => {
  const { body } = pullRequestBody(task, proposal, revision, loaded, { ...opts, images: "inline" });
  expect(body).not.toContain("data:image");
  expect(body).not.toContain("doroko-image:");
  expect(body).not.toContain("## More images");
});

test("a pull request body fits GitHub's limit: diff first, then notes, then the text is shortened", () => {
  const big = { ...revision, diff: revision.diff + "+x\n".repeat(30_000) };
  const one = pullRequestBody(task, proposal, big, loaded, { ...opts, images: "none" });
  expect(one.body.length).toBeLessThanOrEqual(PR_BODY_LIMIT);
  expect(one.dropped).toEqual(["the diff"]);
  const huge = { ...big, explanation: "word ".repeat(20_000) };
  const two = pullRequestBody(task, proposal, huge, loaded, { ...opts, images: "none", trackerUrl: "https://doroko.example/t/px.gif" });
  expect(two.body.length).toBeLessThanOrEqual(PR_BODY_LIMIT);
  expect(two.dropped).toContain("the end of the explanation");
  expect(two.body.trimEnd().endsWith("![](https://doroko.example/t/px.gif)")).toBe(true);
});

test("an export with view tracking shows nothing but an invisible pixel, and never names the tool", () => {
  const r = buildReport(task, proposal, revision, loaded, { ...opts, images: "inline", trackerUrl: "https://share.example/t/px.gif" });
  expect(r.markdown.trimEnd().endsWith("![](https://share.example/t/px.gif)")).toBe(true);
  expect(r.markdown).not.toMatch(/record|track|doroko/i);
  expect(r.html).toContain('width="1" height="1" alt=""');
  expect(r.html.replace(/<[^>]+>/g, "")).not.toMatch(/record|track|doroko/i);
});
