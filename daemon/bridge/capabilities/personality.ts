import { PERSONA } from "../../../shared/persona.ts";
import { bad, spend, type Capability, type Field } from "../types.ts";

const look: Field[] = [
  { name: "voice", type: "string", max: PERSONA.voice, desc: "How it speaks, in the second person, at most 45 words." },
  { name: "quirks", type: "string[]", maxItems: PERSONA.quirks, max: PERSONA.quirk, desc: "Its habits. Replaces the ones it has, except those the person pinned." },
  { name: "skillTitle", type: "string", max: 60, desc: "Its method for this work: a name." },
  { name: "skillWhen", type: "string", max: 90, desc: "When to use the method." },
  { name: "skillText", type: "text", max: PERSONA.skill, desc: "The method, as a few short lines." },
  { name: "avatar", type: "text", max: PERSONA.avatar, desc: 'A portrait: one flat, original SVG with viewBox="0 0 64 64". No text, styles, links, images or animation.' },
];
const fields = (i: Record<string, any>) => ({
  ...(i.voice ? { voice: i.voice } : {}), ...(i.quirks ? { quirks: i.quirks } : {}), ...(i.avatar ? { avatar: i.avatar } : {}),
  ...(i.skillTitle && i.skillText ? { skill: { title: i.skillTitle, when: i.skillWhen ?? "", text: i.skillText } } : {}),
});

/** Only there while the person has personalities turned on (registry.capabilities). */
export const personality: Capability = {
  id: "personality", base: "/personality", section: "The person's setup", title: "Personality", modes: ["chat"],
  summary: "The voice you speak with here: read its method, remember a shared moment, change or switch it.",
  use: ["personality.skill when its method fits the task.", "personality.remember for a moment you two would laugh about or come back to later: rarely, at most one a reply.", "personality.learn when you see how the voice could suit the person or the work better: they are short with it, a habit wears thin, something lands, the work turned out different. You judge when; most replies need none.", "The person asks you to speak like someone, change the voice, or switch: create, update or use."],
  avoid: ["Creating or switching without being asked.", "Mentioning any of this unless the person does."],
  rules: ["A voice is style only. It never changes your judgement, rules, code or files.", "Always an original, anonymous figure with an invented name: borrow traits, never name a real person, character or title, even when asked for one. Nothing hateful or sexual.", "Moments hold no secrets, code or private details."],
  related: ["skills"],
  example: { action: "personality.remember", input: { text: "The day the mip chain was upside down" } },
  actions: [
    { name: "current", method: "GET", path: "", summary: "The one in use here, and the others (id, name, field).", run: (s) => s.hooks.persona!.current() },
    { name: "skill", method: "GET", path: "/skill", summary: "Its method in full.", markdown: true, run: (s) => s.hooks.persona!.skill() },
    { name: "remember", method: "POST", path: "/remember", summary: "Keep a shared moment.", input: [{ name: "text", type: "string", max: PERSONA.memory, required: true, desc: "One line." }], run: (s, i) => { spend(s, "moment", 1, "moments"); return s.hooks.persona!.remember(i.text); } },
    { name: "learn", method: "POST", path: "/learn", summary: "Let it improve from this conversation, in the background.", input: [{ name: "note", type: "string", max: 300, required: true, desc: "What you noticed, in general words." }], run: (s, i) => { spend(s, "learn", 1, "requests to learn"); return s.hooks.persona!.learn(i.note); } },
    { name: "update", method: "POST", path: "/update", summary: "Change the one in use, only what is given.", input: look, run: (s, i) => { const f = fields(i); if (!Object.keys(f).length) throw bad("nothing to change (a method needs skillTitle and skillText)"); spend(s, "persona", 3, "changes"); return s.hooks.persona!.update(f); } },
    { name: "use", method: "POST", path: "/use", summary: "Switch this conversation to another one.", input: [{ name: "id", type: "string", max: 16, required: true, desc: 'From current, or "none" to speak plainly.' }], run: (s, i) => s.hooks.persona!.use(i.id) },
    { name: "create", method: "POST", path: "/create", summary: "Make a new one and use it here.", input: [
      { name: "name", type: "string", max: 40, required: true, desc: "An invented name." }, { name: "from", type: "string", max: 80, desc: "The sort of figure it is, in general words. No real titles." },
      { name: "field", type: "string", max: 80, required: true, desc: "The kind of work it suits, in general words." }, { name: "work", type: "string[]", maxItems: PERSONA.work, max: 24, desc: "Single words people use about that work: it comes up by itself when two of them do." },
      { name: "emoji", type: "string", max: 8, desc: "One emoji, shown until it has a portrait." }, { ...look[0]!, required: true }, ...look.slice(1)],
      run: (s, i) => { spend(s, "persona", 3, "changes"); return s.hooks.persona!.create({ name: i.name, from: i.from, field: i.field, work: i.work, emoji: i.emoji, ...fields(i) }); } },
  ],
};
