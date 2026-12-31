import { expect, test } from "bun:test";
import { CHANNEL_AGENT, CHANNEL_WS } from "../../shared/channel.ts";
import { validateRpc } from "../../shared/rpc.ts";
import { mentionsIn, selectedTagsIn, tagRecipients } from "./mentions.ts";

const ann = { id: "a1".repeat(8), name: "Annika" }, ben = { id: "b2".repeat(8), name: "Benno" }, people = [ann, ben];

test("selected people keep their stable IDs with visible handles, in text order", () => {
  const selected = new Map([["Annika", ann.id], ["Benno", ben.id]]);
  expect(selectedTagsIn("Please check @Benno, then @Annika. @src/maps.ts", selected)).toEqual([
    { handle: "Benno", id: ben.id }, { handle: "Annika", id: ann.id },
  ]);
  expect(selectedTagsIn("Please check @Annika", new Map([["Annika", ann.id], ["Benno", ben.id]]))).toEqual([{ handle: "Annika", id: ann.id }]);
});

test("selected IDs and legacy @handles dedupe while file mentions stay separate", () => {
  const text = "@Annika @Benno then @Annika @src/maps.ts";
  const tags = selectedTagsIn(text, new Map([["Annika", ann.id]]));
  expect(tags).toEqual([{ handle: "Annika", id: ann.id }]);
  expect(mentionsIn(text, new Set(["src/maps.ts"]))).toEqual(["src/maps.ts"]);
  const recipients = tagRecipients(text, tags, people, new Set(["src/maps.ts"]));
  expect(recipients).toEqual({ ids: [ann.id, ben.id], only: true });
  const payload = { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: "c3".repeat(8), prompt: text, participate: true, tag: recipients.ids, ...(recipients.only ? { only: true } : {}) };
  expect(validateRpc("chat.send", payload)).toMatchObject({ tag: [ann.id, ben.id], only: true });
});

test("plain historical @handles still resolve without picker metadata", () => {
  expect(tagRecipients("@Benno please check", [], people)).toEqual({ ids: [ben.id], only: true });
});

test("invalid selected IDs remain subject to channel RPC validation", () => {
  const recipients = tagRecipients("@Annika", [{ handle: "Annika", id: "not-an-id" }], people);
  expect(recipients.ids).toEqual(["not-an-id"]);
  expect(validateRpc("chat.send", { ws: CHANNEL_WS, agent: CHANNEL_AGENT, thread: "c3".repeat(8), prompt: "@Annika", participate: true, tag: recipients.ids })).toBeNull();
});
