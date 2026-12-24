import { useEffect, useState } from "preact/hooks";
import { effectsShown } from "../theme.ts";

const EVERY = 3200;
// Lengths must not be a multiple of STEP, or some words would never come up (words.test.ts).
const STEP = 7;
export const WORDS = {
  Thinking: ["Thinking", "Pondering", "Musing", "Mulling it over", "Untangling", "Noodling", "Scheming", "Brewing", "Percolating", "Simmering", "Tinkering", "Daydreaming",
    "Deliberating", "Ruminating", "Puzzling", "Sleuthing", "Connecting dots", "Chasing a hunch", "Weighing options", "Reading between the lines", "Consulting the rubber duck",
    "Juggling ideas", "Following the thread", "Turning it over", "Squinting at it", "Doing the maths", "Charting a course", "Stirring the pot", "Spelunking", "Calibrating",
    "Conjuring", "Contemplating", "Cogitating", "Distilling", "Unravelling", "Hatching a plan", "Sketching in the margins", "Orbiting the problem", "Warming up neurons", "Hypothesising",
    "Sharpening pencils", "Peering into the abyss", "Rummaging", "Triangulating", "Marinating", "Wrangling", "Theorising"],
  Writing: ["Writing", "Composing", "Drafting", "Putting it into words", "Wordsmithing", "Weaving", "Scribbling", "Typing away", "Polishing", "Spelling it out", "Inking", "Assembling sentences", "Narrating"],
};
export type Mood = keyof typeof WORDS;
/** The word for the nth change of a reply that started at `from`: a different order for every reply, the same on every screen. */
export const wordAt = (mood: Mood, from: number, n: number) => { const l = WORDS[mood]; return l[(Math.floor(Math.abs(from) / 1000) + n * STEP) % l.length]!; };

/** A changing word for what the agent is doing; the plain one when animations are off. */
export function useWord(mood: Mood, from: number, on: boolean): string {
  const [, tick] = useState(0), moving = on && effectsShown();
  useEffect(() => { if (!moving) return; const t = setInterval(() => tick((n) => n + 1), EVERY); return () => clearInterval(t); }, [moving]);
  return moving ? wordAt(mood, from, Math.max(0, Math.floor((Date.now() - from) / EVERY))) : mood;
}
