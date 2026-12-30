import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { localState, serverKey, trustedAsKept } from "./accountkey.ts";
import { useLiveConnection, useLiveEvents } from "./live.ts";
import { lazy } from "./lazy.tsx";
import { Logo } from "./icons.tsx";
import { STATIC } from "./build.ts";
import { Button } from "./ui.tsx";

const AccountKeySection = lazy<{ onReady: () => void }>(() => import("./accountkeyui.tsx").then((m) => m.AccountKeySection)); // only a browser that is not trusted yet needs it

/**
 * The account key is required: until the account has one and this browser is trusted for it, the dashboard shows only how to get there
 * (web/accountkey.ts). Devices refuse everything else until they are authorized, so nothing would work without it anyway.
 */
export function KeyGate({ children, onLogout }: { children: ComponentChildren; onLogout: () => void }) {
  const [state, setState] = useState<"loading" | "ok" | "setup" | "error">("loading");
  const [why, setWhy] = useState("");
  const { connected } = useLiveConnection();
  useLiveEvents(() => {}); // keeps trying to connect while this screen is up
  const check = async () => {
    try {
      // With the server away, what it last said about this browser opens the app: devices check everything themselves.
      const k = await serverKey(true).catch((e) => { if ((e as Error)?.name === "ServerAway") return serverKey(); throw e; });
      const l = await localState();
      if (!k.rootPk) throw new Error("Identity unavailable. Sign out and restore your identity.");
      setState(l.supported && k.rootPk && l.trusted ? "ok" : "setup");
    } catch (e) { setWhy(e instanceof Error ? e.message : String(e)); setState("error"); }
  };
  useEffect(() => {
    void check();
    void trustedAsKept().then((ok) => { if (ok) setState((s) => s === "loading" ? "ok" : s); }, () => {}); // the answer above still decides
  }, []);
  useEffect(() => { if (connected && state !== "loading") void check(); }, [connected]); // the server is back: its word again
  if (state === "ok") return <>{children}</>;
  // Checking: the same plain loader the app shows next, so a refresh never flashes the setup screen
  if (state === "loading") return <div class="connecting" role="status" aria-label="Loading"><Logo size={40} /><span class="connecting-spin" aria-hidden="true" /></div>;
  return (
    <div class="keygate">
      <div class="keygate-in">
        <div class="keygate-brand"><Logo size={36} /><h1>Trust this browser</h1></div>
        {state === "error" && <><p class="faint">Could not check your account key.</p>{why && <p class="faint small">{why}</p>}<Button onClick={() => { setState("loading"); void check(); }}>Try again</Button></>}
        {state === "setup" && <>
          <p class="faint small">{STATIC ? "Use your recovery code to trust this browser again." : "Approve this browser from one that already holds your account key, or use your recovery code."}</p>
          <AccountKeySection onReady={() => void check()} />
        </>}
        <Button ghost sm icon="logout" onClick={onLogout}>Sign out</Button>
      </div>
    </div>
  );
}
