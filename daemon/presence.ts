/** Whether the person has Doroko open: a browser with a direct channel to this device, now or a moment ago (a phone drops it when it sleeps). */
const LINGER = 5 * 60_000;
let open = 0, left = 0;
export const arrived = () => { open++; };
export const gone = (now = Date.now()) => { open = Math.max(0, open - 1); left = now; };
export const browserHere = (now = Date.now()) => open > 0 || now - left < LINGER;
