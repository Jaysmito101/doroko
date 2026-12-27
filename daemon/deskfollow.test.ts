import { expect, test } from "bun:test";
import type { Block } from "../shared/agentchat.ts";
import { PAGES, validPeerOp } from "../shared/peerops.ts";
import { followJob, pagesFrom, pagesOut } from "./deskfollow.ts";

const id = (n: number) => String(n).repeat(16), widget = (n: number, html = `<p>${n}</p>`, data?: string): Block => ({ k: "widget", id: id(n), title: "W" + n, html, ...(data ? { data } : {}) });

test("widgets of an agent on another device: every page arrives once, one at a time, before the reply is over", async () => {
  const blocks: Block[] = [{ k: "text", text: "Look" }, widget(1), widget(2, "<p>2</p>", '{"a":1}')], got = pagesFrom(() => false), sent: string[] = []; let shown: Block[] = [], polls = 0;
  for await (const g of followJob({ reports: new Map(), sleep: async () => {}, stopped: () => false, reconnecting: () => {}, send: async () => {}, poll: async () => {
    if (++polls === 2) throw Object.assign(new (await import("./bridge/types.ts")).ApiError(503, "gone")); // an answer that got lost is asked for again
    const op = validPeerOp({ op: "desk", q: "poll", persona: id(9), job: id(8), have: got.have() }) as any, o = pagesOut(blocks, op.have ?? []);
    if (o.page) sent.push(o.page.key.slice(0, 16)); expect(o.blocks.every((b) => b.k !== "widget" || !b.html)).toBe(true);
    return { state: o.left ? "running" : "done", blocks: o.blocks, page: o.page };
  } })) { got.take(g.page); shown = g.blocks.flatMap((b) => b.k === "widget" ? got.block(b) : [b]); }
  expect(shown).toEqual(blocks); expect(sent).toEqual([id(1), id(2)]);
  expect(pagesOut([widget(1, "<p>new</p>")], got.have()).page?.html).toBe("<p>new</p>"); expect(pagesOut(blocks, got.have()).page).toBeUndefined();
});

test("what does not hold up is not shown, nor sent again", () => {
  const got = pagesFrom((x) => x === id(3)), key = (n: number) => id(n) + ":abc";
  got.take({ key: key(1), html: "x".repeat(60_001) }); got.take({ key: key(2), html: "<p>", data: "{no" }); got.take({ key: key(3), html: "<p>" }); got.take({ key: "../x", html: "<p>" });
  for (const n of [1, 2, 3, 4]) expect(got.block(widget(n, "<script>smuggled</script>"))).toEqual([]);
  expect(got.have()).toEqual([key(1), key(2), key(3)]);
  expect(got.block({ k: "progress", label: "x", value: "9" as any, done: false })).toEqual([{ k: "progress", label: "x", done: false }]);
  const op = (more: object) => validPeerOp({ op: "desk", persona: id(9), job: id(8), ...more });
  expect(op({ q: "poll", have: ["nope"] })).toBeNull(); expect(op({ q: "poll", have: Array(PAGES + 1).fill(key(1)) })).toBeNull(); expect(op({ q: "stop" })).toEqual({ op: "desk", q: "stop", persona: id(9), job: id(8) } as any);
  expect(op({ q: "event", widget: id(1), data: '{"a":1}' })).toMatchObject({ q: "event", data: '{"a":1}' }); expect(op({ q: "event", widget: id(1), data: "{no" })).toBeNull();
});

test("questions of an agent on another device: plain ones, forms and plans, never an approval, a review or a secret", () => {
  const got = pagesFrom((x) => x === id(7)), ask = (n: number, more = {}): any => ({ k: "ask", id: id(n), question: "Which?", options: ["A", "B"], allowText: false, state: "waiting", at: 5, ...more });
  const plain = ask(1, { later: true }), form = ask(2, { options: [], kind: "form", title: "Order", fields: [{ name: "n", label: "How many", type: "number" }] }), plan = ask(3, { options: [], kind: "plan", title: "Move", markdown: "1. Move it" });
  const o = pagesOut([plain, form, plan], []); expect((o.blocks[2] as any).markdown).toBe(""); expect(got.block(o.blocks[2]!)).toEqual([]);
  got.take(o.page); expect(o.blocks.flatMap(got.block)).toEqual([plain, form, plan]); expect(pagesOut([plan], got.have()).page).toBeUndefined();
  for (const bad of [ask(4), ask(4, { later: true, scope: "shell", options: "no" }), ask(4, { kind: "secret", title: "x" }), ask(4, { kind: "review", title: "x" }), ask(4, { kind: "form", title: "x", fields: [{ name: "../" }] }), ask(4, { later: true, state: "odd" }), ask(7, { later: true })]) expect(got.block(bad)).toEqual([]);
  expect(got.block(ask(4, { later: true, scope: "shell" }))[0]).not.toHaveProperty("scope");
  const op = (more: object) => validPeerOp({ op: "desk", q: "answer", persona: id(9), ask: id(1), answer: "A", ...more }); expect(op({ late: true })).toMatchObject({ late: true }); expect(op({ answer: "" })).toBeNull(); expect(op({ ask: "x" })).toBeNull();
});
