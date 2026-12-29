/**
 * What the web app's page may load and reach. Any secure WebSocket: the owner of an account chooses the relays its browsers find their devices
 * through (shared/meet.ts), and no server is told which. What is sent there is sealed; the page still runs no code but its own.
 */
export const APP_CSP = "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' data: blob:; " +
  "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* wss: https://api.github.com; manifest-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'self'";

/**
 * The sample of the app on the first page (web/demo): the app's own components with made-up data, in a frame. It gets no origin, so nothing this
 * browser keeps for Doroko can be read from it, and it can reach nothing at all.
 */
export const DEMO_RULES = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";
export const DEMO_CSP = `sandbox allow-scripts; ${DEMO_RULES}; frame-ancestors 'self'`;
