import { useRef } from "preact/hooks";
import { normalizePairCode } from "../shared/account.ts";
import { toast } from "./api.ts";
import { Button, Field } from "./ui.tsx";

type Props = { id: string; label: string; code: string; setCode: (code: string) => void };

export function PairCodeField({ id, label, code, setCode }: Props) {
  const input = useRef<HTMLInputElement>(null);
  async function paste() {
    try {
      const clean = normalizePairCode(await navigator.clipboard.readText());
      if (!/^\d{6}$/.test(clean)) {
        toast("Copy just the six-digit pairing code and try again.", true);
        return;
      }
      setCode(clean);
    } catch {
      input.current?.select();
      toast("Paste the code directly into the field.", true);
    }
  }

  return (
    <Field label={label} id={id}>
      <input ref={input} id={id} class="mono" inputMode="numeric" placeholder="000000" autoComplete="off" spellcheck={false}
        value={code} onInput={(e) => setCode(normalizePairCode(e.currentTarget.value))} />
      <Button block onClick={paste}>Paste pairing code</Button>
    </Field>
  );
}
