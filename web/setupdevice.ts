import { nostrBoard } from "../shared/board.ts";
import { MAX_MEET_RELAYS, meets, type MeetSettings } from "../shared/meet.ts";
import { Meeting } from "../shared/meeting.ts";
import { isSetupDevice, SETUP_HELLO, SETUP_LABEL, setupKeys, type SetupDevice, type SetupHello } from "../shared/setup.ts";
import { accountDevices, currentRevocations, pairDevice, syncAccount } from "./accountkey.ts";
import { askNow } from "./api.ts";
import { appAddress, FIRST_RELAYS, RELEASES } from "./build.ts";
import { streamCodec } from "./codec.ts";
import { rememberDeviceKey } from "./devicekeys.ts";
import { addThrough, lookFor } from "./live.ts";
import { meetSettings, saveMeet } from "./meetcopy.ts";

/** How the account's devices are found. The first device without a server brings relays with it; later ones need them to be on. */
async function howFound(): Promise<MeetSettings> {
  const now = await meetSettings();
  if (meets(now)) return now;
  if ((await accountDevices()).devices.length) throw new Error("Your other devices use the server only, so they could not find this one. First choose Relays first or Server first in Account → Finding devices.");
  const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) => x.toString(16).padStart(2, "0")).join("");
  return { mode: "relays", relays: FIRST_RELAYS, secret, seq: (await currentRevocations())?.seq ?? -1 };
}

/**
 * Add a device that waits with a one-time code (`doroko setup`, shared/setup.ts). What proves both sides is the same as with a server: the
 * device was told this account on the device, and shows here that it knows the pairing code before this browser signs for its key.
 */
export async function setupDevice(code: string): Promise<SetupDevice> {
  const { meet: secret, pairing } = await setupKeys(code), meet = await howFound();
  const relays = [...new Set([...FIRST_RELAYS, ...meet.relays])].slice(0, 2 * MAX_MEET_RELAYS);
  const meeting = new Meeting({ secret, boards: relays.map((url) => nostrBoard(url)), codec: streamCodec });
  try {
    const { value: dev } = await meeting.ask<SetupDevice>(SETUP_LABEL, SETUP_HELLO, { app: appAddress(), ...(RELEASES ? { releases: RELEASES } : {}) } satisfies SetupHello, 25_000)
      .catch((e: Error) => { throw new Error(/did not answer/.test(e.message) ? "No device answered to that code. Check it, and that doroko setup still runs there." : e.message); });
    if (!isSetupDevice(dev)) throw new Error("The device sent something unexpected. Update Doroko on it.");
    addThrough({ dev: dev.id, meeting });
    await saveMeet(meet);
    const step = await pairDevice(dev.id, dev.name, meet);
    if (step.step === "trust") throw new Error(`${dev.name} was told another account. Run the command shown here on it.`);
    rememberDeviceKey(dev.id, dev.name, step.step === "confirm" ? await step.finish(pairing) : step.idpk);
    void introduce(dev.id);
    return dev;
  } finally { addThrough(undefined); meeting.close(); }
}
/** It starts knowing nobody: this browser tells it who else belongs to the account, once it can be reached the usual way. */
async function introduce(dev: string) {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 2500 * (i + 1)));
    lookFor(dev);
    try { await syncAccount(dev); await askNow(); return; } catch { /* its sessions are just starting over */ }
  }
}
