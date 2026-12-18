import { describe, expect, test } from "bun:test";
import { parseDashEvent, parseDashMsg, parseDeviceMsg, parseServerMsg } from "./protocol.ts";
import { platformKeys } from "./platform.ts";
import { DAEMON_VERSION, MIN_PEER_PROTOCOL, PROTOCOL_FIRST_VERSION, PROTOCOL_VERSION, cmpVersion, freshness, platformKey, protocolOk } from "./version.ts";

describe("cmpVersion", () => {
  test("numeric, not lexical", () => {
    expect(cmpVersion("0.10.0", "0.9.9")).toBe(1);
    expect(cmpVersion("0.2.0", "0.3.0")).toBe(-1);
    expect(cmpVersion("1.0", "1.0.0")).toBe(0);
  });
  test("ignores prerelease suffix and junk", () => {
    expect(cmpVersion("0.3.0-beta", "0.3.0")).toBe(0);
    expect(cmpVersion("", "0.0.1")).toBe(-1);
  });
});

describe("freshness / protocolOk / platformKey", () => {
  test("freshness", () => {
    expect(freshness("0.2.0", "0.3.0")).toBe("outdated");
    expect(freshness("0.3.0", "0.3.0")).toBe("current");
    expect(freshness("0.4.0", "0.3.0")).toBe("ahead");
  });
  test("the protocol is part of the version: a lower protocol is outdated even at the same version number", () => {
    expect(freshness("0.3.3", "0.3.3", 7, 8)).toBe("outdated");
    expect(freshness("0.3.3", "0.3.3", 9, 8)).toBe("ahead");
    expect(freshness("0.3.3", "0.3.3", 8, 8)).toBe("current");
    expect(freshness("0.3.2", "0.3.3", 8, 8)).toBe("outdated");
    expect(freshness("0.4.0", "0.3.3", 7, 8)).toBe("outdated"); // a newer version number does not rescue an older protocol
  });
  test("a protocol bump needs a release bump, and forces an update", () => {
    const first = PROTOCOL_FIRST_VERSION[PROTOCOL_VERSION];
    expect(first).toBeDefined(); // add the new protocol to PROTOCOL_FIRST_VERSION in shared/version.ts
    expect(cmpVersion(DAEMON_VERSION, first!)).toBeGreaterThanOrEqual(0); // and bump the version in package.json
    expect(MIN_PEER_PROTOCOL).toBe(PROTOCOL_VERSION);
  });
  test("a peer with no protocol is protocol 1", () => {
    expect(protocolOk(undefined, 1)).toBe(true);
    expect(protocolOk(undefined, 2)).toBe(false);
    expect(protocolOk(3, 2)).toBe(true);
  });
  test("platform keys", () => {
    expect(platformKey("win32", "x64")).toBe("windows-x64");
    expect(platformKey("linux", "arm64")).toBe("linux-arm64");
    expect(platformKey("darwin", "x64")).toBe("darwin-x64");
    expect(platformKey("freebsd", "x64")).toBeNull();
    expect(platformKey("linux", "ia32")).toBeNull();
  });
  test("Linux has a separate musl flavour (Alpine); no other OS does", () => {
    expect(platformKey("linux", "x64", "musl")).toBe("linux-x64-musl");
    expect(platformKey("linux", "arm64", "musl")).toBe("linux-arm64-musl");
    expect(platformKey("linux", "x64", "glibc")).toBe("linux-x64");
    expect(platformKey("win32", "x64", "musl")).toBe("windows-x64");
    expect(platformKey("darwin", "arm64", "musl")).toBe("darwin-arm64");
    expect(platformKeys("linux", "x64")).toEqual(["linux-x64", "linux-x64-musl"]);
    expect(platformKeys("win32", "x64")).toEqual(["windows-x64"]);
    expect(platformKeys("freebsd", "x64")).toEqual([]);
  });
});

describe("protocol messages stay compatible", () => {
  test("a terminal of any size is fitted, never rejected (a rejection would close the whole dashboard connection)", () => {
    const t = (cols: number, rows: number) => parseDashMsg(JSON.stringify({ t: "terminal", dev: "abc", session: "a".repeat(16), action: "resize", cols, rows }));
    expect(t(10, 2)).toMatchObject({ cols: 20, rows: 5 });
    expect(t(900, 400)).toMatchObject({ cols: 300, rows: 100 });
    expect(t(80, 24)).toMatchObject({ cols: 80, rows: 24 });
    expect(t(80.5, 24)).toBeNull();
  });
  test("inbox_read carries \"all\" or a short list of integer ids, nothing else", () => {
    const p = (ids: unknown) => parseDashEvent(JSON.stringify({ t: "inbox_read", ids }));
    expect(p("all")).toEqual({ t: "inbox_read", ids: "all" });
    expect(p([1, 2])).toEqual({ t: "inbox_read", ids: [1, 2] });
    for (const bad of [undefined, "some", [1.5], ["1"], Array.from({ length: 101 }, (_, i) => i)]) expect(p(bad)).toBeNull();
  });
  test("daemon requests may name methods with digits (remote.p2p) but nothing else odd", () => {
    const req = (method: string) => parseDeviceMsg(JSON.stringify({ t: "req", id: "abc", method, params: {} }));
    expect(req("remote.p2p")).toMatchObject({ t: "req", method: "remote.p2p" });
    expect(req("remote.fs")).toMatchObject({ t: "req", method: "remote.fs" });
    for (const bad of ["2fa.x", "Remote.fs", "remote/fs", "remote_fs", "remote.fs ", ""]) expect(req(bad)).toBeNull();
  });
  test("a legacy hello (no protocol) is accepted as protocol 1", () => {
    const m = parseDeviceMsg(JSON.stringify({ t: "hello", version: "0.2.0", hostname: "h", os: "linux", arch: "x64" }));
    expect(m).toMatchObject({ t: "hello", protocol: 1 });
  });
  test("a modern hello carries its protocol; junk protocol falls back to 1", () => {
    expect(parseDeviceMsg(JSON.stringify({ t: "hello", version: "0.3.0", protocol: 2, hostname: "h", os: "linux", arch: "x64" }))).toMatchObject({ protocol: 2 });
    expect(parseDeviceMsg(JSON.stringify({ t: "hello", version: "0.3.0", protocol: "x", hostname: "h", os: "linux", arch: "x64" }))).toMatchObject({ protocol: 1 });
  });
  test("a legacy welcome (only lastSeq) parses as an older server", () => {
    expect(parseServerMsg(JSON.stringify({ t: "welcome", lastSeq: 5 }))).toEqual({ t: "welcome", lastSeq: 5, protocol: 1, version: "", latest: "" });
  });
  test("welcome carries server info; hostile version strings are dropped", () => {
    expect(parseServerMsg(JSON.stringify({ t: "welcome", lastSeq: 0, protocol: 2, version: "0.3.0", latest: "0.3.0" }))).toMatchObject({ protocol: 2, version: "0.3.0", latest: "0.3.0" });
    expect(parseServerMsg(JSON.stringify({ t: "welcome", lastSeq: 0, protocol: 2, version: "<script>alert(1)</script>", latest: "0.3.0" }))).toMatchObject({ version: "" });
  });
  test("incompatible message", () => {
    expect(parseServerMsg(JSON.stringify({ t: "incompatible", minProtocol: 3, latest: "0.4.0" }))).toEqual({ t: "incompatible", minProtocol: 3, latest: "0.4.0" });
    expect(parseServerMsg(JSON.stringify({ t: "incompatible", minProtocol: "no" }))).toBeNull();
  });
});
