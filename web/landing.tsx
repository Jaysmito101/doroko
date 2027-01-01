import { useEffect, useRef, useState } from "preact/hooks";
import { BASE, RELEASES } from "./build.ts";
import { COUNTED, happened, sawWelcome } from "./usage.ts";
import { Icon, Logo } from "./icons.tsx";
import { getTheme } from "./theme.ts";
import { LOGIN } from "./welcome.ts";

/**
 * What somebody who is not signed in sees first: the app itself, at work on made-up devices (web/demo), under one line that says what it is.
 * The frame gets no origin and no network: it can neither read what this browser keeps for Doroko nor send anything.
 */
export function Landing() {
  const frame = useRef<HTMLIFrameElement>(null), [there, setThere] = useState(false);
  useEffect(sawWelcome, []);
  useEffect(() => { // all it can ask for is what the button here does, and say that it was tried
    let tried = false;
    const on = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      if (e.data === "doroko:open") { happened("welcome.open"); location.hash = LOGIN; }
      else if (e.data === "doroko:tried" && !tried) { tried = true; happened("welcome.try"); }
    };
    addEventListener("message", on);
    return () => removeEventListener("message", on);
  }, []);
  return <main class="land">
    <header class="land-top">
      <Logo size={26} />
      <div class="land-say">
        <h1>Your coding agents, on all your computers, in one chat.</h1>
        <p>Free and open source. No account to sign up for, and a server only if you want one.</p>
      </div>
      <div class="land-go">
        {RELEASES && <a class="btn land-github" href={RELEASES.replace(/\/releases$/, "")} target="_blank" rel="noreferrer" onClick={() => happened("welcome.source")}><Icon name="github" />GitHub</a>}
        <a class="btn btn-primary" href={LOGIN} onClick={() => happened("welcome.open")}>Open Doroko</a>
      </div>
    </header>
    <p class="land-note"><Icon name="message" size={13} /><span>A sample to try. Nothing you type is sent.{COUNTED && " Visits and clicks are counted anonymously."}</span></p>
    {!there && <p class="loading land-wait" role="status">Opening the sample…</p>}
    <iframe ref={frame} onLoad={() => setThere(true)} class={"land-app" + (there ? "" : " is-loading")} title="A sample of Doroko" src={`${BASE}demo.html?theme=${getTheme()}`} sandbox="allow-scripts" referrerpolicy="no-referrer" />
  </main>;
}
