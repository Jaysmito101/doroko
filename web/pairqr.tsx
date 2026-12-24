import { encodeQR } from "@paulmillr/qr";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { toast } from "./api.ts";
import { pairingLink, scannedPairRoot } from "./pairlink.ts";
import { Button, Sheet } from "./ui.tsx";

export function BrowserInvite({ root }: { root: string }) {
  const [show, setShow] = useState(false);
  const link = pairingLink(location.origin, root);
  const qr = useMemo(() => {
    if (!show) return;
    const bytes = encodeQR(link, "gif", { border: 4, ecc: "medium" });
    return "data:image/gif;base64," + btoa(String.fromCharCode(...bytes));
  }, [show, link]);
  const copy = async () => {
    try { await navigator.clipboard.writeText(link); toast("Open the link in your new browser"); }
    catch { toast("Could not copy the link", true); }
  };
  return <>
    <div class="cluster">
      <Button sm onClick={copy}>Copy browser pairing link</Button>
      <Button sm aria-expanded={show} onClick={() => setShow(!show)}>{show ? "Hide QR code" : "Show QR code"}</Button>
    </div>
    {qr && <>
      <img class="pair-qr" src={qr} alt="Doroko browser pairing QR code" />
      <p class="small">On the new browser, select <b>Scan QR code</b> at sign-in, then <b>Pair this browser</b>. Review the request here and enter the six-digit code.</p>
    </>}
  </>;
}

export function PairScanner({ onClose, onScan }: { onClose: () => void; onScan: (root: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState("");
  const [hint, setHint] = useState("Starting camera…");
  useEffect(() => {
    const player = video.current!;
    let stopped = false;
    let stream: MediaStream | undefined;
    const stop = () => {
      stopped = true;
      stream?.getTracks().forEach(track => track.stop());
      player.srcObject = null;
    };
    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError("Scanning needs a camera and a browser with camera access over HTTPS.");
        return;
      }
      const { QRCanvas } = await import("@paulmillr/qr/dom.js");
      if (stopped) return;
      const canvas = new QRCanvas();
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
      if (stopped) return stop(); // Permission may have been granted after closing the sheet.
      stream.getVideoTracks()[0]?.addEventListener("ended", () => {
        if (stopped) return;
        stop();
        setError("Camera access ended. Reopen the scanner to try again.");
      }, { once: true });
      player.srcObject = stream;
      await player.play();
      if (stopped) return;
      setHint("Center the pairing QR code from Account → Account key in the camera.");
      while (!stopped) {
        const { videoHeight: h, videoWidth: w } = player;
        if (player.readyState >= 2 && w && h) {
          const scale = Math.min(1, 800 / Math.max(w, h));
          const text = canvas.drawImage(player, Math.round(h * scale), Math.round(w * scale));
          if (text) {
            const root = scannedPairRoot(text, location.origin);
            if (root) {
              stop();
              onScan(root);
              return;
            }
            setHint("That QR code isn’t for this Doroko site. Scan the pairing code from your owner browser.");
          }
        }
        await new Promise(resolve => setTimeout(resolve, 160));
      }
    };
    void start().catch(e => {
      if (stopped) return;
      stop();
      setError(e.name === "NotAllowedError" ? "Camera access was denied. Allow camera access and try again." : "Could not start the camera. Check that it’s available and try again.");
    });
    const close = () => { stop(); onClose(); };
    const onVisibility = () => { if (document.hidden) close(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", close);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", close);
      stop();
    };
  }, []);
  return <Sheet title="Scan QR code" onClose={onClose}>
    {error ? <p role="alert">{error} You can also open the pairing link from your owner browser.</p> : <>
      <video ref={video} class="pair-camera" muted playsInline aria-label="Camera preview" />
      <p class="small" role="status">{hint}</p>
    </>}
    <Button block onClick={onClose}>{error ? "Back" : "Cancel"}</Button>
  </Sheet>;
}
