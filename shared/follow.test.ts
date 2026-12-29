import { expect, test } from "bun:test";
import type { Turn } from "./agentchat.ts";
import { FOLLOW, addInterest, around, dayOf, parseFollowing, parseInterests, parseReading, patience, quiet, reacted, reactionsOn, sentAway, setFollowing, takenUp, welcome } from "./follow.ts";
import { pickChat } from "./desk.ts";

test("a reading: a remark needs a reason, a nod does not, and anything else is not posted", () => {
  const r = parseReading("MARK warn: the proxy cuts long downloads\nTHOUGHT: They fix downloads; I suspect the proxy.\n**SAY** risk: The proxy closes after 100 s.\nResume needs a Range header.\nLEARN fact downloads: Proxies cut long responses\nDRAWN: Download resuming.\nBACK 2d: did the retry hold?\nBRING: @Arue");
  expect(r).toEqual({ say: "The proxy closes after 100 s.\nResume needs a Range header.", mark: "warn", note: "the proxy cuts long downloads", thought: "They fix downloads; I suspect the proxy.", learn: { kind: "fact", topic: "downloads", text: "Proxies cut long responses" }, drawn: "download resuming", back: { days: 2, what: "did the retry hold?" }, bring: "Arue" });
  expect(parseReading("NOTHING")).toEqual({ say: "" }); expect(parseReading("SAY: nothing\nMARK agree")).toEqual({ say: "", mark: "agree" });
  expect(parseReading("SAY: Great work, all of it!")).toEqual({ say: "", mark: "look", note: "Great work, all of it!" }); // no reason
  expect(parseReading("I think this is fine.").say).toBe(""); expect(parseReading("Yes, I am here.", true).say).toBe("Yes, I am here."); expect(parseReading("SAY: Here.", true).say).toBe("Here.");
  expect(parseReading("LEAVE").leave).toBeUndefined(); expect(parseReading("SAY: I am off.\nLEAVE", true)).toEqual({ say: "I am off.", leave: true });
  expect(parseReading("THOUGHT: mail me at a@b.co, token sk-abcdefghijklmnopqrstuvwxyz0123456789").thought).not.toMatch(/a@b|sk-abc/);
  expect(parseReading("BACK 90d: later").back!.days).toBe(FOLLOW.back);
});

const turn = (id: string, over: object) => ({ id, prompt: "", state: "done", startedAt: 1, endedAt: 2, attachments: [], blocks: [], rev: 0, ...over }) as unknown as Turn;
test("what the person did with a remark: took it up, or passed it over", () => {
  const said = turn("a", { via: "persona", guest: true, persona: { id: "p", name: "Ada" }, blocks: [{ k: "text", text: "The proxy truncates large downloads" }] }), then = (p: string) => takenUp([said, turn("b", { prompt: p })], 0);
  expect(then("commit")).toBe(false); expect(then("why does the proxy truncate it?")).toBe(true); expect(then("ada is right")).toBe(true); expect(takenUp([said], 0)).toBeUndefined();
  expect(welcome([false, false, false])).toBe(-1); expect(welcome([undefined, false, false])).toBe(0); expect(welcome([true, false, false, false])).toBe(1); expect(welcome([])).toBe(0);
});

test("the file of chats it follows: a line is set, kept, dropped and its own words stay", () => {
  const now = new Date(2026, 5, 10, 12).getTime(), a = { thread: "a".repeat(16), title: 'Fix "it"', thought: "Proxy (maybe) cuts it", day: dayOf(now), back: { day: "2026-06-12", what: "did it hold (really)?" } }, b = { thread: "b".repeat(16), device: "Old laptop", title: "UI", thought: "Calm", day: dayOf(now) };
  let text = setFollowing(undefined, a, a, now); text = setFollowing(text + "my own words\n", b, b, now);
  expect(parseFollowing(text)).toEqual([b, { ...a, title: "Fix  it " }]); expect(text).toContain("my own words");
  expect(parseFollowing(setFollowing(text, a, { ...a, thought: "Fixed", back: undefined }, now)).map((x) => x.thought)).toEqual(["Fixed", "Calm"]);
  expect(parseFollowing(setFollowing(text, b, undefined, now + FOLLOW.keep * 2)).length).toBe(1); // the one it promised to come back to stays
});

test("interests grow by use, near ones count as one, and old ones fade", () => {
  let text = addInterest(undefined, "download resuming"); text = addInterest(text, "download resume"); text = addInterest(text, "color theory");
  expect(parseInterests(text)).toEqual([{ topic: "download resuming", n: 2 }, { topic: "color theory", n: 1 }]);
  for (let i = 0; i < 70; i++) text = addInterest(text, "sqlite"); const l = parseInterests(text);
  expect(l[0]!.topic).toBe("sqlite"); expect(l.some((x) => x.topic === "color theory")).toBe(false);
  for (const w of "abcdefghijklmnopqrstuvwxyzabcd".split("").map((c, i) => `${c}${c}${c}${i}`)) text = addInterest(text, w); expect(parseInterests(text).length).toBeLessThanOrEqual(FOLLOW.interests);
});

test("it reads what it is drawn to more often", () => {
  const chats = [{ id: "dull", at: 1e12, draw: 0 }, { id: "mine", at: 1e12, draw: 8 }], n = Array.from({ length: 1000 }, (_, i) => pickChat(chats, 1e12, i / 1000)!.id).filter((x) => x === "mine").length;
  expect(n).toBeGreaterThan(850); expect(n).toBeLessThan(1000);
});

test("whoever was called or spoke stays for a while, and is gone when bored or moved on", () => {
  const me = (id: string) => turn(id, { prompt: "and " + id }), ada = turn("s", { guest: true, prompt: "@Ada?", via: "call", persona: { id: "p", name: "Ada" }, blocks: [{ k: "text", text: "The proxy" }] });
  const read = (id: string, more = {}) => turn(id, { prompt: id, seen: [{ id: "p", ...more }] }), last = me("z"), ids = (l: Turn[]) => [...around([...l, last], last).keys()], n = patience("p", "s");
  expect(n).toBeGreaterThanOrEqual(2); expect(n).toBeLessThanOrEqual(4);
  expect(ids([ada, me("a"), me("b"), me("c")])).toEqual(["p"]); expect(ids([ada, ...Array.from({ length: FOLLOW.company }, (_, i) => me("m" + i))])).toEqual([]);
  expect(ids([ada, ...Array.from({ length: n - 1 }, (_, i) => read("r" + i))])).toEqual(["p"]); expect(ids([ada, ...Array.from({ length: n }, (_, i) => read("r" + i))])).toEqual([]);
  expect(ids([ada, ...Array.from({ length: n }, (_, i) => read("r" + i, { mark: "agree" }))])).toEqual(["p"]); // it had something to it
  expect(ids([ada, read("r", { moved: true, mark: "look" })])).toEqual([]); expect(ids([read("r", { moved: true }), ada])).toEqual(["p"]);
  expect(parseReading("MARK agree\nMOVE")).toEqual({ say: "", mark: "agree", moved: true });
});

test("a message that only sends agents away needs no answer; one that says more does", async () => {
  const { onlySentAway } = await import("./follow.ts"), l = [{ name: "Tom" }, { name: "Zib Farrow" }, { name: "The Emperor" }], who = (s: string) => onlySentAway(s, l).map((x) => x.name);
  for (const s of ["tom go away", "Tom, go away please.", "ok tom you can go away now, thanks", "@Tom stop reading here"]) expect(who(s)).toEqual(["Tom"]);
  expect(who("tom and zib farrow go away")).toEqual(["Tom", "Zib Farrow"]); expect(who("all agents go away")).toHaveLength(3);
  for (const s of ["tom go away and fix the tests", "Commit it. Tom, go away", "fix the popup, tom go away", "go away", "tom", "why did tom go away"]) expect(who(s)).toEqual([]);
});

test("telling an agent to stop reading is understood, also misspelt, and work about reading is not", () => {
  const l = [{ name: "Zib Farrow" }, { name: "Morrígan" }, { name: "Ada" }], who = (s: string) => sentAway(s, l).map((x) => x.name);
  for (const s of ["Zib stop reading this", "zib farrow, sop reading here please", "commit it. and Zib don't read this chat anymore", "stop reading this thread zib", "Stop lurking, Zib!", "@Zib-Farrow dont need to read this anymore", "Zib, you don't have to read here", "zib no need to read this chat anymore", "Zib doesnt need to read this"]) expect(who(s)).toEqual(["Zib Farrow"]);
  expect(sentAway("Ada dont read this anymore", [{ name: "Mo" }, { name: "Ada" }]).map((x) => x.name)).toEqual(["Ada"]); // a name inside another word is no name
  for (const s of ["Zib go away", "ok @Zib-Farrow please leave", "zib, leave this chat", "get out zib"]) expect(who(s)).toEqual(["Zib Farrow"]);
  expect(who("everyone go away please")).toHaveLength(3); for (const s of ["Zib, leave the tests alone", "Zib don't go away", "zib make the popup go away when I click outside", "why did Zib leave?"]) expect(who(s)).toEqual([]);
  expect(who("morrigan and ada stop reading here")).toEqual(["Morrígan", "Ada"]); expect(who("all agents stop reading this chat")).toEqual(["Zib Farrow", "Morrígan", "Ada"]);
  for (const s of ["Ada's parser should stop reading at EOF", "stop reading the config twice, like Ada said", "stop reading this", "Zib, why did you stop reading?x y", "why does Zib keep reading this", "Ada, you don't need to read the whole file", "no need to read the logs, Zib", "`Zib stop reading this`"]) expect(who(s)).toEqual([]);
});

test("reactions: one of a kind each, taken back again, and shown with the nods of readers", () => {
  const r = (id: string, mark: any, on?: "ask") => ({ id, name: id, mark, at: 1, ...(on ? { on } : {}) });
  let l = reacted(undefined, r("you", "love")); l = reacted(l, r("you", "love")); expect(l).toHaveLength(1);
  l = reacted(l, r("you", "love", "ask")); l = reacted(l, r("a", "agree")); expect(l).toHaveLength(3);
  const x = turn("t", { reacts: l, seen: [{ id: "a", name: "a", at: 1, mark: "agree" }, { id: "b", name: "b", at: 1, mark: "agree", note: "yes" }] });
  expect(reactionsOn(x)).toEqual([{ mark: "agree", by: [{ id: "a", name: "a" }, { id: "b", name: "b", note: "yes" }] }, { mark: "love", by: [{ id: "you", name: "you" }] }]);
  expect(reactionsOn(x, "ask")).toEqual([{ mark: "love", by: [{ id: "you", name: "you" }] }]);
  expect(reacted(l, r("you", "love"), false)).toHaveLength(2);
  expect(takenUp([turn("m", { via: "persona", persona: { id: "a", name: "a" }, reacts: [r("you", "agree")] })], 0)).toBe(true);
});

test("a reply that is only a reaction or a wish to stay silent leaves no reply; anything more stays", () => {
  const t = (text: string, over = {}) => turn("q", { prompt: "it works", blocks: [{ k: "text", text }], ...over }), by = { id: "agent", name: "Claude Code" };
  for (const s of ["👍", " ❤\n", "❤️"]) { const x = t(s); expect(quiet(x, by)).toBe(true); expect(x).toMatchObject({ quiet: true, blocks: [], reacts: [{ id: "agent", on: "ask" }] }); }
  const none = t("(no reply)"); expect(quiet(none, by)).toBe(true); expect(none.reacts).toBeUndefined(); expect(quiet(t("(no reply)"), by, false)).toBe(false); expect(quiet(t("They asked us to stop. (no reply)"), by)).toBe(true); expect(quiet(t("They asked us to stop. (no reply)"), by, false)).toBe(false);
  for (const s of ["👍 Done", "👍👍", "", "No reply from the server: it times out.", "There was no reply", "no reply yet"]) expect(quiet(t(s), by)).toBe(false);
  for (const s of ["no reply", "No reply.", "[no reply]", "*(no reply)*", "`no reply`", "(no reply needed)"]) { const x = t(s); expect(quiet(x, by)).toBe(true); expect(x).toMatchObject({ quiet: true, blocks: [] }); expect(quiet(t(s), by, false)).toBe(false); }
  expect(quiet(t("👍", { state: "error" }), by)).toBe(false); expect(quiet(t("👍", { prompt: "" }), by)).toBe(false);
  const silentRound = t("(no reply)", { prompt: "", via: "round" });
  expect(quiet(silentRound, by)).toBe(true);
  expect(silentRound).toMatchObject({ quiet: true, blocks: [] });
  expect(silentRound.reacts).toBeUndefined();
});

test("the main agent hears others: nothing, a reaction, or it answers", async () => {
  const { parseHeard, quiet } = await import("./follow.ts");
  expect(parseHeard("NOTHING")).toEqual({ answer: false }); expect(parseHeard("REACT look")).toEqual({ answer: false, mark: "look" });
  expect(parseHeard("**ANSWER**: Tom asks about the test")).toEqual({ answer: true }); expect(parseHeard("REACT constructor")).toEqual({ answer: false });
  expect(parseHeard("LEAVE")).toEqual({ answer: false, leave: true });
  expect(parseHeard("I would answer this")).toEqual({ answer: false });
  const turn = (over: object) => ({ id: "a", prompt: "", attachments: [], startedAt: 1, endedAt: 1, state: "done", blocks: [], rev: 1, ...over }) as any;
  const to = turn({ guest: true }), mine = turn({ via: "round", blocks: [{ k: "text", text: "👀" }] });
  expect(quiet(mine, { id: "agent", name: "Codex" }, true, to)).toBe(true);
  expect(to.reacts).toEqual([expect.objectContaining({ id: "agent", mark: "look" })]); expect(to.reacts[0].on).toBeUndefined(); expect(mine.quiet).toBe(true);
});
test("a reader can ask to see the commands first", () => { expect(parseReading("OPEN")).toEqual({ say: "", open: true }); });
