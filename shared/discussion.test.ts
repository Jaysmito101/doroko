import { expect, test } from "bun:test";
import { discussionCommand, discussionInvite, discussionText, type Discussion } from "./discussion.ts";
import type { Turn } from "./agentchat.ts";
import { validateRpc } from "./rpc.ts";
import { validPeerOp } from "./peerops.ts";

const host = { name: "Merlin", id: "aaaaaaaaaaaaaaaa", emoji: "", hue: 1, v: 1 };
const guest = { ...host, name: "Tom", id: "bbbbbbbbbbbbbbbb" };
const members = [host, guest], thread = "cccccccccccccccc";
const room: Discussion = { id: thread, members, replies: 0, next: 0, limit: 6, passes: 0 };

test("a DM host joins a named guest, a regular chat needs two participants", () => {
  const request = "Can you discuss with Tom on braces versus indentation?";
  expect(discussionInvite(request, members, host.id)?.members).toEqual([host.id, guest.id]);
  expect(discussionInvite(request, members)).toBeUndefined();
  expect(discussionInvite("@Merlin @Tom debate braces until I say stop", members)?.continuous).toBe(true);
  expect(discussionInvite("Don't discuss with Tom", members, host.id)).toBeUndefined();
  expect(discussionInvite("Discuss with Merlin about Tom", members, host.id)).toBeUndefined();
});

test("only discussion messages enter the guest prompt even if a private turn arrives between replies", () => {
  const turn = { state: "done", prompt: "Old private DM", blocks: [] } as unknown as Turn;
  const topic = { ...turn, discussion: room.id, prompt: "Which syntax?" };
  const answer: Turn = { ...topic, prompt: "", persona: host, blocks: [{ k: "text", text: "Braces" }] };
  const transcript = discussionText(room, [turn, topic, { ...turn, prompt: "Private background task" }, answer, { ...answer, discussion: "other", blocks: [{ k: "text", text: "Other group" }] }]);
  expect(transcript).toBe("Participants: Merlin, Tom\nPerson: Which syntax?\nMerlin: Braces");
  expect(validPeerOp({ op: "desk", persona: host.id, q: "discuss", transcript })).not.toBeNull();
  expect(validPeerOp({ op: "desk", persona: host.id, q: "discuss", transcript: "" })).toBeNull();
});

test("discussion controls are explicit and scoped to the current group", () => {
  expect(discussionCommand("Tom, leave us.", members)).toEqual({ action: "remove", member: guest.id });
  expect(discussionCommand("pause the discussion", members).action).toBe("pause");
  expect(discussionCommand("resume", members).action).toBe("resume");
  expect(discussionCommand("stop", members).action).toBe("end");
  expect(discussionCommand("Stop using that example", members).action).toBe("message");
  const start = { thread, action: "start", text: "Debate", members: [host.id, guest.id], limit: 0 };
  expect(validateRpc("chat.discussion", start)).toEqual(start);
  expect(validateRpc("chat.discussion", { ...start, members: [host.id, host.id] })).toBeNull();
  expect(validateRpc("chat.discussion", { ...start, limit: -1 })).toBeNull();
  expect(validateRpc("chat.discussion", { thread, action: "end" })).toBeNull();
});
