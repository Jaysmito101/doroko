import { PairCodeField } from "./paircodefield.tsx";
import { useEffect, useRef, useState } from "preact/hooks";
import { validPairCode } from "../shared/pairing.ts";
import { approveBrowser, pendingApprovals, requestApproval, type ApprovalRequest } from "./accountkey.ts";
import { toast } from "./api.ts";
import { Button, Notice, Sheet, Spinner } from "./ui.tsx";

export function RequestBrowserSheet({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    const cancel = new AbortController();
    const start = async () => {
      setCode(""); setError("");
      try {
        const pair = await requestApproval(cancel.signal);
        if (!cancel.signal.aborted) setCode(pair.code);
        await pair.done;
        if (!cancel.signal.aborted) done.current();
      } catch (e) { if (!cancel.signal.aborted) setError((e as Error).message); }
    };
    void start();
    return () => cancel.abort();
  }, [attempt]);
  return (
    <Sheet title="Approve from another browser" onClose={onClose}>
      <div class="stack">
        {error ? <><Notice tone="warn">{error}</Notice><Button primary block onClick={() => setAttempt((a) => a + 1)}>Start a new request</Button></>
          : code ? <>
            <p class="small">In a browser that holds your account key, open <b>Account → Account key</b>, select this browser’s request, and enter this code. It lasts ten minutes and works once.</p>
            <div class="mono recovery-code">{code}</div>
            <Button block icon="copy" onClick={() => void navigator.clipboard.writeText(code).then(() => toast("Copied"), () => toast("Select and copy the code", true))}>Copy pairing code</Button>
            <div class="pair-wait" role="status"><Spinner /><span class="faint small">Waiting for approval. Keep this tab open.</span></div>
          </> : <div class="pair-wait" role="status"><Spinner /><span class="faint small">Creating request…</span></div>}
      </div>
    </Sheet>
  );
}

export function useBrowserApprovals() {
  const [requests, setRequests] = useState<ApprovalRequest[]>([]);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!document.hidden) {
        const list = await pendingApprovals().catch(() => null);
        if (!active) return;
        if (list) {
          if (list.some((r) => !seen.current.has(r.id))) toast("A browser is requesting access. Open Account → Account key to review it.");
          seen.current = new Set(list.map((r) => r.id));
          setRequests(list);
        }
      }
      timer = setTimeout(poll, 4000);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, []);
  return requests;
}

export function ApproveBrowserSheet({ request, onClose, onDone }: { request: ApprovalRequest; onClose: () => void; onDone: () => void }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), [request.id]);
  const approve = async () => {
    if (busy || !validPairCode(code)) return;
    setBusy(true);
    setError("");
    const cancel = pending.current = new AbortController();
    try { await approveBrowser(request, code, cancel.signal); if (!cancel.signal.aborted) onDone(); }
    catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <Sheet title={`Approve ${request.label}`} onClose={onClose}>
      <form class="stack" onSubmit={(e) => { e.preventDefault(); void approve(); }}>
        <p class="small">Use the code shown on the browser you’re signing in to. Approval gives it access to your devices and encrypted inbox.</p>
        <PairCodeField label="Pairing code from the new browser" id="browser-pair-code" code={code} setCode={setCode} />
        {error && <Notice tone="warn">{error}</Notice>}
        <Button primary block type="submit" disabled={busy || !validPairCode(code)}>{busy ? "Approving…" : "Approve browser"}</Button>
      </form>
    </Sheet>
  );
}
