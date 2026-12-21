import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api } from "./api.ts";
import { localState, serverKey } from "./accountkey.ts";
import { AccountKeySection } from "./accountkeyui.tsx";
import { Logo } from "./icons.tsx";
import { Button, Spinner } from "./ui.tsx";

/**
 * The account key is required: until the account has one and this browser is trusted for it, the dashboard shows only how to get there
 * (web/accountkey.ts). Devices refuse everything else until they are authorized, so nothing would work without it anyway.
 */
export function KeyGate({ children, onLogout }: { children: ComponentChildren; onLogout: () => void }) {
  const [state, setState] = useState<"loading" | "ok" | "setup" | "error">("loading");
  const [hasKey, setHasKey] = useState(false);
  const check = async () => {
    try {
      const [k, l] = await Promise.all([serverKey(true), localState()]);
      setHasKey(!!k.rootPk);
      setState(l.supported && k.rootPk && l.trusted ? "ok" : "setup");
    } catch { setState("error"); }
  };
  useEffect(() => { void check(); }, []);
  if (state === "ok") return <>{children}</>;
  const logout = async () => { await api("/api/logout", "POST"); onLogout(); };
  return (
    <div class="keygate">
      <div class="keygate-in">
        <div class="keygate-brand"><Logo size={36} /><h1>{hasKey ? "Trust this browser" : "Set up your account key"}</h1></div>
        {state === "loading" && <Spinner />}
        {state === "error" && <><p class="faint">Could not check your account key.</p><Button onClick={() => { setState("loading"); void check(); }}>Try again</Button></>}
        {state === "setup" && <>
          <p class="faint small">{hasKey
            ? "Your devices only accept browsers trusted for your account key. Enter your recovery code to trust this one."
            : "Doroko now requires an account key: your devices accept only browsers you trusted, and your browsers only devices you authorized, so nobody else (not even the server) can reach them. Create it once; then authorize each device."}</p>
          <AccountKeySection onReady={() => void check()} />
        </>}
        <Button ghost sm icon="logout" onClick={() => void logout()}>Sign out</Button>
      </div>
    </div>
  );
}
