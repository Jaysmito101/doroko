import { useEffect, useRef, useState } from "preact/hooks";
import { fmtSize } from "../api.ts";
import { loadRawImage } from "../rawimage.ts";
import { useBackCloses, usePullDown } from "../gestures.ts";
import { Icon } from "../icons.tsx";
import { Spinner } from "../ui.tsx";

type Raw = { mime: string; size: number; tooLarge: boolean; data: string };
const cache = new Map<string, Raw>();
const remember = (k: string, v: Raw) => { cache.set(k, v); if (cache.size > 24) cache.delete(cache.keys().next().value!); };

/** Full-screen view of one image. Escape or a click outside closes it. */
export function Lightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null), pic = useRef<HTMLDivElement>(null);
  useBackCloses(onClose); usePullDown(pic, onClose);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    close.current?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("keydown", key, true);
    const overflow = document.body.style.overflow; document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", key, true); document.body.style.overflow = overflow; prev?.focus(); };
  }, []);
  return (
    <div class="lightbox" ref={pic} role="dialog" aria-modal="true" aria-label={alt || "Image"} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <button ref={close} type="button" class="btn btn-icon lightbox-x" aria-label="Close image" onClick={onClose}><Icon name="x" size={20} /></button>
      <img src={src} alt={alt} />
    </div>
  );
}

/** An image from the device's workspace, shown inline (what an agent points at with doroko-image:). Tap to enlarge. */
export function WorkspaceImage({ devId, wsId, path, alt }: { devId: string; wsId: string; path: string; alt: string }) {
  const key = `${devId}/${wsId}/${path}`;
  const [raw, setRaw] = useState<Raw | null>(cache.get(key) ?? null);
  const [err, setErr] = useState("");
  const [big, setBig] = useState(false);
  useEffect(() => {
    if (cache.has(key)) { setRaw(cache.get(key)!); return; }
    let alive = true; setRaw(null); setErr("");
    loadRawImage(devId, wsId, path).then((r) => { if (alive) { remember(key, r); setRaw(r); } }).catch((e) => { if (alive) setErr((e as Error).message); });
    return () => { alive = false; };
  }, [key]);
  if (err) return <span class="md-imgerr"><Icon name="image" size={14} /> {alt || path}: {err}</span>;
  if (!raw) return <span class="md-imgwait"><Spinner /></span>;
  if (raw.tooLarge) return <span class="md-imgerr"><Icon name="image" size={14} /> {alt || path} is {fmtSize(raw.size)}, too large to show here</span>;
  const src = `data:${raw.mime};base64,${raw.data}`;
  return (
    <>
      <button type="button" class="md-imgbtn" onClick={() => setBig(true)} aria-label={`Enlarge ${alt || path}`}><img src={src} alt={alt || path} loading="lazy" /></button>
      {alt && <span class="md-caption">{alt}</span>}
      {big && <Lightbox src={src} alt={alt || path} onClose={() => setBig(false)} />}
    </>
  );
}
