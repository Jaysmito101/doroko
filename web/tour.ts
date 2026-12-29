import { href } from "./router.ts";
import { effectsShown } from "./theme.ts";

/** The first of these that is on the screen: on a phone some of the navigation is behind More. */
const shown = (...selectors: string[]) => () => selectors.map((s) => document.querySelector(s)).find((e) => e?.getClientRects().length) as Element;
const nav = (page: string) => shown(`.nav-link[href="${href(page ? [page] : [])}"]`, ".nav-more");

/** Shows a new person around: after they made an account, and from the Account page. The texts are put in as HTML, so nothing but what is written here goes in. */
export async function startTour() {
  const { driver } = await import("driver.js");
  const tour = driver({
    animate: effectsShown(), showProgress: true, progressText: "{{current}} of {{total}}", nextBtnText: "Next", prevBtnText: "Back", doneBtnText: "Add a computer", popoverClass: "tour", stagePadding: 4, stageRadius: 6,
    steps: [
      { popover: { title: "Welcome to Doroko", description: "Your coding agents, on all your computers, in one chat. Here is how to get going." } },
      { element: nav("devices"), popover: { title: "Add a computer", description: "Agents run on your own computers. You run one command there, then enter the code it shows. To let agents work on it, also run <code>doroko agents on</code>." } },
      { element: nav(""), popover: { title: "Start a chat", description: "Pick a computer, a folder and an agent, such as Claude Code or Codex. Then write to it like to a colleague." } },
      { element: nav("personalities"), popover: { title: "Build your team", description: "Give agents a name, a speciality and a memory. Tag one with @ in any chat, and it can call in others to help." } },
      { element: nav("account"), popover: { title: "Keep a way back in", description: "There is no password to reset. Keep your recovery code and file safe. You also add your phone or another browser here." } },
      { popover: { title: "Ready?", description: "Add your first computer now, and start a chat on it.", onNextClick: () => { tour.destroy(); location.hash = href(["devices"], { add: "1" }); } } },
    ],
  });
  tour.drive();
}
