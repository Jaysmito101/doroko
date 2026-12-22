import { createCore, type CoreIn, type CoreOut } from "./rtccore.ts";

/** Web Worker entry for the direct device channels' core (web/rtccore.ts); built on its own by scripts/build-web.ts. */
const scope = self as unknown as { postMessage(m: CoreOut, transfer: Transferable[]): void; onmessage: ((e: MessageEvent<CoreIn>) => void) | null };
const handle = createCore((m, transfer) => scope.postMessage(m, transfer ?? []));
scope.onmessage = (e) => handle(e.data);
