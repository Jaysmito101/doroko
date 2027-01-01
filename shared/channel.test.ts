import { expect, test } from "bun:test";
import { CARD_STATES, boardText, boardView, changeBoard, inColumn, openCardCount, quickMoveState, withoutQA, type Card } from "./channel.ts";

const by = { id: "you", name: "You" };

test("Cancelled is a visible terminal section and does not count as open", () => {
  const board = [
    { id: "1", title: "Active", state: "doing", at: 1 },
    { id: "2", title: "Finished", state: "done", at: 2 },
    { id: "3", title: "Stopped", state: "cancelled", at: 3 },
  ] as Card[];
  expect(CARD_STATES.cancelled).toBe("Cancelled");
  expect(inColumn(board, "cancelled").map((c) => c.id)).toEqual(["3"]);
  expect(openCardCount(board)).toBe(1);
  expect(boardText(board, { done: 2, cancelled: 2, note: 100, max: 1000 })).toContain("[cancelled]");
  expect(quickMoveState("todo")).toBe("doing");
  expect(quickMoveState("doing")).toBe("review");
  expect(quickMoveState("review")).toBe("done");
  expect(quickMoveState("done")).toBeUndefined();
  expect(quickMoveState("cancelled")).toBeUndefined();
});

test("cancellation records the move and cannot be reopened, reassigned or deleted", () => {
  const open = changeBoard([], { title: "Keep the patch" }, by, 1, "1");
  const cancelled = changeBoard(open, { id: "1", state: "cancelled" }, by, 2, "1");
  expect(cancelled[0]).toMatchObject({ state: "cancelled", log: [{ what: "added it to To do" }, { what: "moved it from To do to Cancelled" }] });
  expect(() => changeBoard(cancelled, { id: "1", state: "doing" }, by, 3, "2")).toThrow("stay closed");
  expect(() => changeBoard(cancelled, { id: "1", who: { id: "ab".repeat(8), name: "Agent" } }, by, 3, "2")).toThrow("stay closed");
  expect(() => changeBoard(cancelled, { id: "1", remove: true }, by, 3, "2")).toThrow("stay closed");
});

test("cancelled cards do not fill the open-card limit or get evicted for new work", () => {
  const board = Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1), title: `Cancelled ${i + 1}`, state: "cancelled", at: i }) as Card);
  const next = changeBoard(board, { title: "New work" }, by, 200, "101");
  expect(next).toHaveLength(101);
  expect(next.slice(0, 100).every((c) => c.state === "cancelled")).toBe(true);
  expect(openCardCount(next)).toBe(1);
});

test("an older state value round-trips without being coerced", () => {
  const card = { id: "1", title: "Keep its state", state: "cancelled", at: 1 } as Card;
  const persisted = { board: [card] };
  expect(withoutQA(persisted)).toBe(false);
  expect(boardView(persisted.board)[0]).toMatchObject({ state: "cancelled" });
  expect(boardView(persisted.board)[0]).not.toHaveProperty("next");
  const edited = changeBoard(persisted.board, { id: "1", note: "Details remain editable" }, by, 2, "2");
  expect(edited[0]).toMatchObject({ state: "cancelled", note: "Details remain editable" });
});

test("a card waits for others until they are done and merged, and never in a circle", async () => {
  const { nextStep } = await import("./channelflow.ts"), { cardIds } = await import("./channel.ts"), ann = { id: "ab".repeat(8), name: "Annika" }, rules = { reviews: 0, owner: false, reviewers: [] };
  let b: Card[] = []; const put = (c: Parameters<typeof changeBoard>[1]) => { b = changeBoard(b, c, ann, b.length + 1, String(b.length + 1)); }, card = (id: string) => b.find((c) => c.id === id)!, next = (id: string) => nextStep(card(id), rules, b);
  put({ title: "one", who: ann }); put({ title: "two", who: ann, after: ["1"] }); put({ title: "three", after: ["2", "1", "2"] });
  expect([card("3").after, next("2")!.text, next("3")]).toEqual([["1", "2"], "Waits for #1", { kind: "wait", who: [], text: "Waits for #1, #2" }]);
  expect(() => put({ id: "1", after: ["3"] })).toThrow("#3 waits for #1 already"); expect(() => put({ id: "1", after: ["1"] })).toThrow("itself"); expect(() => put({ id: "1", after: ["9"] })).toThrow("#9 is not on the board");
  put({ id: "1", state: "done" }); expect([next("2")!.kind, next("3")!.text]).toEqual(["start", "Waits for #2"]);
  card("1").flow = { revisions: [{ no: 1, own: true } as any] }; expect(next("2")!.kind).toBe("wait"); card("1").flow!.landed = 1; expect(next("2")!.kind).toBe("start"); // done is not merged yet
  put({ id: "2", state: "cancelled" }); expect(next("3")!.text).toBe("Waits for #2, which was cancelled"); put({ id: "3", after: ["1"] }); expect(next("3")!.kind).toBe("assign"); expect(card("3").log!.at(-1)!.what).toBe("made it wait for #1");
  put({ id: "1", remove: true }); expect(card("3")).not.toHaveProperty("after");
  expect([cardIds("3, #5 3"), cardIds("none"), cardIds(""), cardIds("all")]).toEqual([["3", "5"], [], null, null]);
});
