import { useEffect, useRef } from "preact/hooks";
import { BASE, RELEASES } from "./build.ts";
import { COUNTED, sawWelcome } from "./usage.ts";
import { Icon, Logo } from "./icons.tsx";
import { getTheme } from "./theme.ts";

/** Where the page leads (web/main.tsx shows the sign-in there). */
export const LOGIN = "#login";
/** Whether an address asks for the sign-in itself: that page, or a link that restores or pairs. */
export const wantsLogin = (hash: string) => hash === LOGIN || hash === "#recover" || new URLSearchParams(hash.slice(1)).has("pair");

/**
 * What somebody who is not signed in sees first: the app itself, at work on made-up devices (web/demo), under one line that says what it is.
 * The frame gets no origin and no network: it can neither read what this browser keeps for Doroko nor send anything.
 */
export function Landing() {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(sawWelcome, []);
  useEffect(() => { // all it can ask for is what the button here does
    const on = (e: MessageEvent) => { if (frame.current && e.source === frame.current.contentWindow && e.data === "doroko:open") location.hash = LOGIN; };
    addEventListener("message", on);
    return () => removeEventListener("message", on);
  }, []);
  return <main class="land">
    <header class="land-top">
      <Logo size={26} />
      <div class="land-say">
        <h1>Your coding agents, on all your computers, in one chat.</h1>
        <p>No account to sign up for, and a server only if you want one.{RELEASES && <> <a href={RELEASES.replace(/\/releases$/, "")} rel="noreferrer">Source code</a></>}</p>
      </div>
      <a class="btn btn-primary" href={LOGIN}>Open Doroko</a>
    </header>
    <p class="land-note"><Icon name="message" size={13} /><span>A sample to try. Nothing you type is sent.{COUNTED && " Visits are counted anonymously."}</span></p>
    <iframe ref={frame} class="land-app" title="A sample of Doroko" src={`${BASE}demo.html?theme=${getTheme()}`} sandbox="allow-scripts" referrerpolicy="no-referrer" />
  </main>;
}
