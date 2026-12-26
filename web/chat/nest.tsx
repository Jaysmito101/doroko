import { createContext } from "preact";

/** The side thread open from this conversation, and how deep that one is (1: straight from the main conversation). Its reply is marked with it. */
export const OpenThread = createContext<{ id: string; level: number } | null>(null);
/** Each level has its own colour, used on its column and on the reply it was opened from (styles/chat.css). */
export const levelClass = (level: number) => `lv lv-${(level - 1) % 4}`;
const STEPS = 4;
/** How deep a side thread is: a step down for each level, the last one is where you are. */
export function NestMark({ level, size = 18 }: { level: number; size?: number }) {
  const n = Math.min(level, STEPS), gap = 18 / Math.max(n, 2), at = (i: number) => 12 + (i - n / 2) * gap;
  return <svg class="nest-mark" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    {Array.from({ length: n }, (_, i) => <path key={i} opacity=".6" d={`M${at(i)} ${at(i)}V${at(i + 1)}H${at(i + 1)}`} />)}
    {Array.from({ length: n + 1 }, (_, i) => <circle key={"c" + i} cx={at(i)} cy={at(i)} r={i === n ? 3.4 : 1.9} fill="currentColor" stroke="none" opacity={i === n ? 1 : 0.6} />)}
  </svg>;
}
