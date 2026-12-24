export const validPairRoot = (root: string) => /^[a-f0-9]{64}$/.test(root);
export const pairingLink = (origin: string, root: string) => origin + "/#pair=" + root;

// Only accept the exact link Doroko generates. Never navigate to a scanned URL.
export function scannedPairRoot(text: string, origin: string): string | undefined {
  const prefix = pairingLink(origin, "");
  if (!text.startsWith(prefix)) return;
  const root = text.slice(prefix.length);
  if (validPairRoot(root)) return root;
}
