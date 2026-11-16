import { describe, expect, test } from "bun:test";
import { parseDeviceMsg, parseServerMsg } from "./protocol.ts";
import { cmpVersion, freshness, platformKey, protocolOk } from "./version.ts";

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
});

describe("protocol messages stay compatible", () => {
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
