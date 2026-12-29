import "./own.ts"; // first
import { render } from "preact";
import { useEffect } from "preact/hooks";
import { ChatsPage } from "../chats.tsx";
import { Frame, Toasts } from "../frame.tsx";
import { PersonalitiesPage } from "../persona.tsx";
import { href, useRoute } from "../router.ts";
import { applyTheme, effectsShown } from "../theme.ts";
import { Button, Empty } from "../ui.tsx";
import { FIRST, READ, begin } from "./sample.ts";

/**
 * The sample of the app on the first page: the app's own frame and pages, on made-up devices (sample.ts). It is a bundle of its own
 * (scripts/build-web.ts) in a frame without an origin (web/landing.tsx), so the app itself has no switch that could show made-up data.
 */
const theme = new URLSearchParams(location.search).get("theme");
if (theme === "light" || theme === "dark") localStorage.setItem("doroko:theme", theme);
if (!effectsShown()) localStorage.setItem("doroko:effects", "0");
applyTheme();
localStorage.setItem("doroko-unread-since", String(Date.now() - 30 * 86_400_000));
for (const id of READ) localStorage.setItem("doroko-chat-seen-" + id, String(Date.now()));

/** To the page around this one, which leads to the real app. */
const openDoroko = () => parent.postMessage("doroko:open", "*");

/** Told once, and only that: the page around this one may count it (web/usage.ts). What was typed stays here. */
let told = false;
addEventListener("doroko:tried", () => { if (!told) parent.postMessage("doroko:tried", "*"); told = true; });

/** The first gesture: "Ask @" in the message box, which shows who can be asked. Not once somebody does something themselves. */
async function invite() {
  let touched = false;
  const stop = () => { touched = true; };
  for (const e of ["pointerdown", "keydown", "wheel"]) addEventListener(e, stop, { once: true, passive: true });
  await begin();
  await new Promise((r) => setTimeout(r, 1200));
  const box = document.querySelector<HTMLTextAreaElement>(".agent-main textarea");
  if (!box || box.value || location.hash !== href(FIRST)) return;
  for (const text of effectsShown() ? ["A", "As", "Ask", "Ask ", "Ask @"] : ["Ask @"]) {
    if (touched || !box.isConnected) return;
    box.value = text;
    box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 130));
  }
}

function Sample() {
  const route = useRoute(), [a] = route.parts;
  useEffect(() => { void invite(); }, []);
  const page = !a || a === "c" || a === "new" || a === "inbox" ? <ChatsPage route={route} /> : a === "personalities" ? <PersonalitiesPage route={route} />
    : <main class="page"><Empty icon="monitor" title="Not in this sample"><p class="small">This page works with your own devices.</p><Button primary onClick={openDoroko}>Open Doroko</Button></Empty></main>;
  return <><Frame route={route} user="you" unread={0} online connected everConnected away={false} onSearch={openDoroko}>{page}</Frame><Toasts /></>;
}

if (!location.hash) history.replaceState(null, "", href(FIRST));
render(<Sample />, document.getElementById("app")!);
