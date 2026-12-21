import { expect, test } from "bun:test";
import { searchTerms, handleGithub, type Vault } from "./githubclient.ts";
import { applyGithub, encryptChange, decryptChange } from "./githubvault.ts";

test("search keeps plain words and allowed qualifiers", () => {
  expect(searchTerms("login redirect")).toBe("login redirect");
  expect(searchTerms("author:octo label:bug is:draft review:approved")).toBe("author:octo label:bug is:draft review:approved");
  expect(searchTerms('label:"needs review" -author:bot')).toBe('label:"needs review" -author:bot');
});

test("search drops qualifiers that could widen it beyond the linked repository", () => {
  expect(searchTerms("repo:other/secret fix")).toBe("fix");
  expect(searchTerms("org:acme user:someone is:issue is:public x")).toBe("x");
  expect(searchTerms("author:a b:c")).toBe("author:a");
});

test("search strips control characters and caps length", () => {
  expect(searchTerms("a\nrepo:x/y\tb")).toBe("a b");
  expect(searchTerms("x".repeat(500)).length).toBeLessThanOrEqual(200);
  expect(searchTerms("author:a)b")).toBe("");
});

test("lastPage reads the rel=last page from a Link header", async () => {
  const { lastPage } = await import("./githubclient.ts");
  expect(lastPage(null)).toBe(1);
  expect(lastPage('<https://api.github.com/repositories/1/branches?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1/branches?per_page=100&page=7>; rel="last"')).toBe(7);
  expect(lastPage('<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x?page=1>; rel="first"')).toBe(1);
});

test("GitHub records are authenticated and bound to their slot", async () => {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const change = { name: "a:1", version: 1, value: "private-token" };
  const sealed = await encryptChange(key, "slot", change);
  expect(sealed).not.toContain(change.value);
  expect(await decryptChange(key, "slot", sealed)).toEqual(change);
  await expect(decryptChange(key, "other", sealed)).rejects.toThrow();
});

test("connection list hides tokens and disconnect removes workspace links", async () => {
  const vault: Vault = { accounts: { 7: { id: 7, login: "test", token: "private", updated_at: 1 } },
    repos: { "d/w": { connection_id: 7, owner: "test", repo: "r" } } };
  const url = "https://example.org/api/github/connections";
  const list = await handleGithub(new Request(url), vault);
  expect(await list!.text()).not.toContain("private");
  await handleGithub(new Request(url + "/7", { method: "DELETE" }), vault);
  expect(vault).toEqual({ accounts: {}, repos: {} });
});

test("browser token sync, offline stale copy and disconnect", async () => {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const first = {}, second = {};
  const url = "/api/github/connections";
  const origin = "https://example.org";
  const token = "private-test-token-123456789";
  const original = globalThis.fetch;
  let sent = "";
  try {
    globalThis.fetch = (async (input, init) => {
      sent = String(input) + " " + new Headers(init?.headers).get("authorization");
      return Response.json({ id: 99, login: "test" });
    }) as typeof fetch;
    const saved = await applyGithub(key, "account", first, {}, origin, url, "POST", { token });
    expect(saved.ok).toBe(true);
    expect(sent).toBe("https://api.github.com/user Bearer " + token);
  } finally { globalThis.fetch = original; }
  expect(JSON.stringify(first)).not.toContain(token);
  const list = await applyGithub(key, "account", second, first, origin, url, "GET");
  expect(await list.json()).toMatchObject({ connections: [{ id: 99, login: "test" }] });
  await applyGithub(key, "account", second, {}, origin, url + "/99", "DELETE");
  const result = await applyGithub(key, "account", first, second, origin, url, "GET");
  expect(await result.json()).toEqual({ connections: [] });
});
