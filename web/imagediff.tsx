import { useState } from "preact/hooks";
import { fmtSize, rpc, useLoad } from "./api.ts";
import { loadRawImage } from "./rawimage.ts";
import { Lightbox } from "./chat/image.tsx";
import { Badge, Spinner } from "./ui.tsx";

type Img = { mime: string; size: number; missing?: boolean; tooLarge: boolean; data: string };

function Side({ title, img, error }: { title: string; img: Img | null; error?: string }) {
  const [dim, setDim] = useState("");
  const [big, setBig] = useState(false);
  const [tiny, setTiny] = useState(false);
  const src = img && !img.missing && !img.tooLarge && img.data ? `data:${img.mime};base64,${img.data}` : "";
  return (
    <figure class="imgdiff-side">
      <figcaption><b>{title}</b>{img && !img.missing && <span class="faint xs">{[dim, fmtSize(img.size)].filter(Boolean).join(" · ")}</span>}</figcaption>
      {src ? (
        <>
          <button type="button" class="md-imgbtn" onClick={() => setBig(true)} aria-label={`Enlarge ${title.toLowerCase()} image`}>
            <img src={src} class={tiny ? "tiny" : ""} alt={`${title} version of the image`} onLoad={(e) => { const i = e.currentTarget as HTMLImageElement; setDim(`${i.naturalWidth} × ${i.naturalHeight}`); setTiny(i.naturalWidth < 64 && i.naturalHeight < 64); }} />
          </button>
          {big && <Lightbox src={src} alt={`${title} version of the image`} onClose={() => setBig(false)} />}
        </>
      ) : (
        <div class="imgdiff-empty faint small">
          {error ? error : !img ? <Spinner /> : img.missing ? "Not in this version." : img.tooLarge ? `Too large to preview (${fmtSize(img.size)}).` : "No preview."}
        </div>
      )}
    </figure>
  );
}

/**
 * Before / after for a changed image. For unstaged changes "before" is the staged (or committed) version and "after" is the file on
 * disk; for staged changes "before" is the last commit and "after" is what is staged.
 */
export function ImageDiff({ devId, wsId, path, mode, commit }: { devId: string; wsId: string; path: string; mode: string; commit?: string }) {
  const staged = mode === "staged";
  // a commit: its parent vs itself; staged: last commit vs the index; unstaged: the index vs the file on disk
  const beforeRev = commit ? `${commit}^` : staged ? "HEAD" : "index";
  const afterRev = commit ?? (staged ? "index" : "");
  const before = useLoad(() => rpc<Img>(devId, "git.blob", { ws: wsId, path, rev: beforeRev }), [devId, wsId, path, mode, commit]);
  const after = useLoad(() => (afterRev ? rpc<Img>(devId, "git.blob", { ws: wsId, path, rev: afterRev }) : loadRawImage(devId, wsId, path).catch(() => ({ mime: "", size: 0, missing: true, tooLarge: false, data: "" }))), [devId, wsId, path, mode, commit]);
  const state = before.data?.missing && !after.data?.missing ? "added" : !before.data?.missing && after.data?.missing ? "deleted" : "changed";
  return (
    <section class="imgdiff" aria-label="Image comparison">
      <div class="imgdiff-head"><Badge tone={state === "added" ? "ok" : state === "deleted" ? "danger" : "warn"}>{before.data && after.data ? state : "loading"}</Badge></div>
      <div class="imgdiff-grid">
        <Side title="Before" img={before.data} error={before.error} />
        <Side title="After" img={after.data} error={after.error} />
      </div>
    </section>
  );
}
