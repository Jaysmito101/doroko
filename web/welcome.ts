/** Where the page leads (web/main.tsx shows the sign-in there). */
export const LOGIN = "#login";
/** Whether an address asks for the sign-in itself: that page, or a link that restores or pairs. */
export const wantsLogin = (hash: string) => hash === LOGIN || hash === "#recover" || new URLSearchParams(hash.slice(1)).has("pair");
