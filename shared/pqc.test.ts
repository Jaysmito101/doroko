import { describe, expect, test } from "bun:test";
import { acceptKeyExchange, initiateKeyExchange, isPqAnswer, isPqEnvelope, isPqOffer } from "./pqc.ts";

describe("hybrid post-quantum E2E (ML-KEM-768 + X25519 + AES-256-GCM)", () => {
  test("completes 1-RTT key exchange and encrypts/decrypts in both directions", async () => {
    const client = initiateKeyExchange();
    expect(isPqOffer(client.offer)).toBe(true);

    const { answer, session: serverSess } = await acceptKeyExchange(client.offer);
    expect(isPqAnswer(answer)).toBe(true);

    const clientSess = await client.finish(answer);
    expect(clientSess.sid).toBe(serverSess.sid);

    const msg = { method: "chat.send", params: { prompt: "Inspect secret prompt" } };
    const envC = await clientSess.encrypt("c", msg);
    expect(isPqEnvelope(envC)).toBe(true);
    expect(JSON.stringify(envC)).not.toContain("secret prompt");
    expect(await serverSess.decrypt("c", envC)).toEqual(msg);

    const reply = { ok: true, result: { text: "Confidential agent reply" } };
    const envS = await serverSess.encrypt("s", reply);
    expect(await clientSess.decrypt("s", envS)).toEqual(reply);
  });

  test("rejects tampering, direction swapping, replays, and stale sequences", async () => {
    const client = initiateKeyExchange();
    const { answer, session: serverSess } = await acceptKeyExchange(client.offer);
    const clientSess = await client.finish(answer);

    const env1 = await clientSess.encrypt("c", { n: 1 });
    const env2 = await clientSess.encrypt("c", { n: 2 });
    const env3 = await clientSess.encrypt("c", { n: 3 });

    // Direction mismatch fails decryption (separate direction keys & AAD)
    await expect(serverSess.decrypt("s", env1)).rejects.toThrow();

    // Tampered ciphertext fails AES-GCM authentication tag
    const tampered = { ...env1, ct: "A" + env1.ct.slice(1) };
    await expect(serverSess.decrypt("c", tampered)).rejects.toThrow();

    // Out-of-order within window works cleanly; replay of same seq is rejected
    expect(await serverSess.decrypt("c", env3)).toEqual({ n: 3 });
    expect(await serverSess.decrypt("c", env2)).toEqual({ n: 2 });
    await expect(serverSess.decrypt("c", env2)).rejects.toThrow(/replayed/);
  });
});
