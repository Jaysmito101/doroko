import type { DeskProgress } from "../shared/desk.ts";
import { ApiError } from "./bridge/types.ts";

export const REPLY_RETENTION = 3 * 3600_000;
type Report = { id: string; state: string; report: string };

function temporary(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false;
  if (e.status === 502 || e.status === 503) return !/too old/i.test(e.message);
  // PeerError also covers refusals and authentication failures. Only retry transport loss.
  return e.status === 400 && /channel (?:to the other device )?(?:is )?(?:closed|dropped)|could not be reached/i.test(e.message);
}

/** Follow an accepted job. Reopen the channel on each poll, never resubmit the original call.
 * A missing acknowledgement is safe: only send the report if the peer still wants that exact request. */
export async function* followJob(io: {
  poll: (stop: boolean) => Promise<DeskProgress>;
  send: (result: Report) => Promise<void>;
  reports: Map<string, Report>;
  reconnecting: () => void;
  stopped: () => boolean;
  sleep: (ms: number) => Promise<void>;
}): AsyncGenerator<DeskProgress> {
  let delay = 1200;
  for (;;) {
    for (let left = delay; left > 0 && !io.stopped(); left -= 600) await io.sleep(Math.min(left, 600));
    const stop = io.stopped();
    try {
      const progress = await io.poll(stop);
      if (stop || io.stopped()) {
        if (!stop) continue;
        return;
      }
      const pending = progress.want && io.reports.get(progress.want.id);
      if (pending && progress.state === "running") {
        await io.send(pending);
        io.reports.delete(pending.id);
      }
      delay = 1200;
      yield progress;
      if (progress.state !== "running") return;
    } catch (e) {
      if (stop) return;
      if (io.stopped()) continue;
      if (!temporary(e)) throw e;
      io.reconnecting();
      delay = Math.min(15_000, delay * 2);
    }
  }
}
