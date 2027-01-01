import { blockBytes, LIMITS, type Block, type Turn } from "../shared/agentchat.ts";

const SHORT = 200;
export const turnBytes = (t: Pick<Turn, "blocks">) => t.blocks.reduce((n, b) => n + blockBytes(b), 0);
/** Keeps a reply within its size: long tool output is shortened first, the oldest first, and then the oldest blocks go. */
export function trim(t: Pick<Turn, "blocks">) {
  while (turnBytes(t) > LIMITS.turnBytes && t.blocks.length > 1) {
    // SHORT + 1: with its "…" a shortened one is that long. Found again, it would be shortened forever, and the whole daemon would hang.
    const big = t.blocks.find((b) => b.k === "tool" && b.output.length > SHORT + 1) as Extract<Block, { k: "tool" }> | undefined;
    const drop = t.blocks.findIndex((b) => b.k !== "ask" && b.k !== "process" && b.k !== "checkpoint" && b.k !== "wait"); // open questions and live cards are never dropped
    if (big) big.output = big.output.slice(0, SHORT) + "…"; else if (drop >= 0) t.blocks.splice(drop, 1); else break;
  }
}
