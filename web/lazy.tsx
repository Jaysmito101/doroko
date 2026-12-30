import type { ComponentType } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ErrorBox } from "./ui.tsx";

const RETRY = "doroko-part-reload";
/**
 * A part of the app that is fetched when it is first shown, so that opening a chat does not wait for the code editor. After an update of the site
 * a tab that is still open asks for files that are gone: it reloads itself once (drafts are kept, see web/chat/composer.tsx), and says so otherwise.
 */
export function lazy<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  let Part: ComponentType<P> | undefined;
  return function Lazy(props: P) {
    const [, tick] = useState(0), [error, setError] = useState(""), [slow, setSlow] = useState(false);
    const get = () => {
      setError("");
      load().then((c) => { Part = c; tick((n) => n + 1); }, (e) => {
        let last = 0; try { last = Number(sessionStorage.getItem(RETRY)) || 0; sessionStorage.setItem(RETRY, String(Date.now())); } catch { last = Date.now(); }
        if (navigator.onLine !== false && Date.now() - last > 60_000) location.reload(); else setError(`This part of Doroko could not be loaded: ${(e as Error).message}`);
      });
    };
    useEffect(() => {
      if (Part) return;
      get();
      const t = setTimeout(() => setSlow(true), 250); // usually there before anyone could read it
      return () => clearTimeout(t);
    }, []);
    if (Part) return <Part {...props} />;
    return error ? <main class="page"><ErrorBox msg={error} retry={get} /></main> : <p class="loading" aria-busy="true">{slow ? "Loading…" : ""}</p>;
  };
}
