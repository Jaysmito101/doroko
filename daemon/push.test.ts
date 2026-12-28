import { expect, test } from "bun:test";
import { createECDH, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { encrypt, push, vapid } from "./push.ts";
import type { PushTarget } from "../shared/alerts.ts";

const un = (s: string) => Buffer.from(s, "base64url");
test("encrypts exactly as RFC 8291 section 5 shows", () => {
  const out = encrypt(Buffer.from("When I grow up, I want to be a watermelon"),
    { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
    { key: un("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), salt: un("DGv6ra1nlYgDCS1FRnbzlw") });
  expect(out.toString("base64url")).toBe("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), jwk = privateKey.export({ format: "jwk" }) as { x: string; y: string; d: string };
const ua = createECDH("prime256v1"); ua.generateKeys();
const to: PushTarget = { endpoint: "https://fcm.googleapis.com/fcm/send/x", p256dh: ua.getPublicKey("base64url"), auth: "BTBZMqHH6r4Tts7J_aSIgg", by: "0".repeat(64), label: "Test",
  pub: Buffer.concat([Buffer.from([4]), un(jwk.x), un(jwk.y)]).toString("base64url"), key: jwk.d };

test("signs for the browser's push service, and names only the server", () => {
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(vapid(to, "https://doroko.example", 1_800_000_000_000))!, [h, p, s] = jwt!.split(".");
  expect(k).toBe(to.pub);
  expect(JSON.parse(un(p!).toString())).toEqual({ aud: "https://fcm.googleapis.com", exp: 1_800_000_000 + 12 * 3600, sub: "https://doroko.example" });
  expect(verify("sha256", Buffer.from(`${h}.${p}`), { key: createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y } }), dsaEncoding: "ieee-p1363" }, un(s!))).toBe(true);
});

test("the push service sees no words, and says when a browser is gone", async () => {
  const seen: { body: Uint8Array; headers: Record<string, string> }[] = [];
  const answer = (status: number) => (async (_: unknown, o: any) => { seen.push(o); return new Response(null, { status }); }) as unknown as typeof fetch;
  const m = { title: "Tom replied", body: "very secret words", tag: "doroko-chat-abc", hash: "#/" };
  expect(await push(to, m, "https://x.y", answer(201))).toBe("sent");
  const all = Buffer.from(seen[0]!.body).toString("latin1") + JSON.stringify(seen[0]!.headers);
  for (const word of ["secret", "Tom", "doroko-chat"]) expect(all).not.toContain(word);
  expect(seen[0]!.headers.Topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
  expect(await push(to, m, "https://x.y", answer(410))).toBe("gone");
  expect(await push(to, m, "https://x.y", answer(403))).toBe("failed");
});
