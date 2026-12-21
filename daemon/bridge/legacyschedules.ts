import { existsSync, readFileSync, rmSync } from "node:fs";
import { writeAtomic } from "../atomicfile.ts";
import { join } from "node:path";
import type { Logger } from "../log.ts";
import { configDir } from "../paths.ts";
import * as schedule from "../schedule.ts";

/**
 * Daemons before protocol 19 kept scheduled agent runs in agent-schedules.json. Tasks live on the device again (daemon/schedule.ts):
 * the old file is moved into this device's calendar once, then it goes.
 */
const file = () => join(configDir(), "agent-schedules.json");
let running = false;

export async function migrateLocalSchedules(logger: Logger) {
  if (running || !existsSync(file())) return;
  running = true;
  try {
    let list: any[] = [];
    try { const v = JSON.parse(readFileSync(file(), "utf8")); if (Array.isArray(v)) list = v; } catch { /* unreadable: nothing to move */ }
    let moved = 0;
    while (list.length) {
      const s = list.shift();
      if (!s || typeof s.prompt !== "string" || typeof s.ws !== "string" || typeof s.agent !== "string" || typeof s.at !== "number") continue;
      try { schedule.saveEvent({
        title: typeof s.title === "string" ? s.title : "", notes: "", prompt: s.prompt, at: Math.max(s.at, Date.now()), ...(s.every ? { every: s.every } : {}), enabled: s.enabled !== false,
        target: { ws: s.ws, agent: s.agent, ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}), ...(s.thread ? { thread: s.thread } : {}) },
      }); } catch { continue; } // unusable: drop it rather than trying forever
      moved++;
      writeAtomic(file(), JSON.stringify(list)); // what is left, so an interruption never uploads one twice
    }
    rmSync(file(), { force: true });
    if (moved) logger.info(`moved ${moved} scheduled run(s) into this device's calendar`);
  } catch (e) {
    logger.warn(`could not move this device's old scheduled runs yet: ${(e as Error).message.slice(0, 160)}`);
  } finally { running = false; }
}
