import { existsSync, readFileSync, rmSync } from "node:fs";
import { writeAtomic } from "../atomicfile.ts";
import { join } from "node:path";
import type { Logger } from "../log.ts";
import { configDir } from "../paths.ts";
import { request } from "../uplink.ts";

/**
 * Daemons before protocol 19 kept scheduled agent runs on the device (agent-schedules.json). They now live in the account calendar on the
 * server. The first time this device connects to a server that has the calendar, its old schedules are moved there, then the file goes.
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
      try { await request("calendar.create", {
        title: typeof s.title === "string" ? s.title : "", prompt: s.prompt, at: Math.max(s.at, Date.now()), ...(s.every ? { every: s.every } : {}), enabled: s.enabled !== false,
        target: { ws: s.ws, agent: s.agent, ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}), ...(s.thread ? { thread: s.thread } : {}) },
      }); } catch (e) {
        if (/invalid calendar task/.test((e as Error).message)) continue; // unusable: drop it rather than trying forever
        throw e;
      }
      moved++;
      writeAtomic(file(), JSON.stringify(list)); // what is left, so an interruption never uploads one twice
    }
    rmSync(file(), { force: true });
    if (moved) logger.info(`moved ${moved} scheduled run(s) from this device to the account calendar`);
  } catch (e) {
    logger.warn(`could not move this device's scheduled runs to the account calendar yet: ${(e as Error).message.slice(0, 160)}`);
  } finally { running = false; }
}
