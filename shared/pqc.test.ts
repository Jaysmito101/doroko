import { describe, expect, test } from "bun:test";
import { SEALED_HEAD, acceptKeyExchange, initiateKeyExchange, isPqAnswer, isPqEnvelope, isPqOffer } from "./pqc.ts";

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
    const tampered = { ...env1, ct: (env1.ct[0] === "A" ? "B" : "A") + env1.ct.slice(1) };
    await expect(serverSess.decrypt("c", tampered)).rejects.toThrow();

    // Out-of-order within window works cleanly; replay of same seq is rejected
    expect(await serverSess.decrypt("c", env3)).toEqual({ n: 3 });
    expect(await serverSess.decrypt("c", env2)).toEqual({ n: 2 });
    await expect(serverSess.decrypt("c", env2)).rejects.toThrow(/replayed/);
  });
});

describe("binary sealing (direct channels, wire 2)", () => {
  const pair = async () => {
    const client = initiateKeyExchange();
    const { answer, session: server } = await acceptKeyExchange(client.offer);
    return { server, client: await client.finish(answer) };
  };
  const bytes = (s: string) => new TextEncoder().encode(s);

  test("seals and opens in both directions; reserved numbers may be sealed in any order", async () => {
    const { server, client } = await pair();
    const a = client.reserve("c"), b = client.reserve("c");
    const mb = await client.sealAt("c", b, bytes("second"));
    const ma = await client.sealAt("c", a, bytes("first"));
    expect(new TextDecoder().decode(await server.open("c", mb))).toBe("second");
    expect(new TextDecoder().decode(await server.open("c", ma))).toBe("first");
    const r = await server.sealAt("s", server.reserve("s"), bytes("reply"));
    expect(new TextDecoder().decode(await client.open("s", r))).toBe("reply");
    expect(new TextDecoder().decode(r)).not.toContain("reply");
  });

  test("refuses replays, tampering, the wrong direction, JSON-form messages and numbers never reserved", async () => {
    const { server, client } = await pair();
    const m = await client.sealAt("c", client.reserve("c"), bytes("x"));
    await expect(server.open("s", m)).rejects.toThrow();
    const bad = m.slice(); bad[bad.length - 1]! ^= 1;
    await expect(server.open("c", bad)).rejects.toThrow();
    await server.open("c", m);
    await expect(server.open("c", m)).rejects.toThrow(/replayed/);
    await expect(client.sealAt("c", 99, bytes("x"))).rejects.toThrow(/reserved/);
    // the same key and number sealed as JSON does not open as binary (different additional data)
    const env = await client.encrypt("c", "x");
    const forged = new Uint8Array(SEALED_HEAD + 16 + 3);
    forged.set(m.subarray(0, 16)); new DataView(forged.buffer).setUint32(12, env.seq);
    await expect(server.open("c", forged)).rejects.toThrow();
  });

  test("a widened replay window accepts a message overtaken by hundreds of later ones", async () => {
    const { server, client } = await pair();
    server.widenReplayWindow(1024);
    const old = client.reserve("c");
    for (let i = 0; i < 300; i++) await server.open("c", await client.sealAt("c", client.reserve("c"), bytes("y")));
    expect(new TextDecoder().decode(await server.open("c", await client.sealAt("c", old, bytes("late"))))).toBe("late");
    expect(() => server.widenReplayWindow(1024)).toThrow(); // only before anything arrived
    const narrow = await pair();
    const late = narrow.client.reserve("c");
    for (let i = 0; i < 70; i++) await narrow.server.open("c", await narrow.client.sealAt("c", narrow.client.reserve("c"), bytes("y")));
    await expect(narrow.server.open("c", await narrow.client.sealAt("c", late, bytes("late")))).rejects.toThrow(/out-of-window/);
  });
});
