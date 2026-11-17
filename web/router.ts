import { useEffect, useState } from "preact/hooks";

export type Route = { parts: string[]; q: URLSearchParams };

function parse(): Route {
  const h = location.hash.replace(/^#\/?/, "");
  const [path = "", query = ""] = h.split("?");
  return { parts: path.split("/").filter(Boolean).map(decodeURIComponent), q: new URLSearchParams(query) };
}

export function useRoute(): Route {
  const [r, setR] = useState(parse);
  useEffect(() => {
    const f = () => setR(parse());
    addEventListener("hashchange", f);
    f(); // the hash may have changed between the first render and now (this listener did not exist yet)
    return () => removeEventListener("hashchange", f);
  }, []);
  return r;
}

export function href(parts: string[], q?: Record<string, string | undefined>): string {
  const qs = q ? new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined) as [string, string][]).toString() : "";
  return "#/" + parts.map(encodeURIComponent).join("/") + (qs ? "?" + qs : "");
}
export const go = (parts: string[], q?: Record<string, string | undefined>) => { location.hash = href(parts, q); };
export const back = () => history.length > 1 ? history.back() : go([]);
