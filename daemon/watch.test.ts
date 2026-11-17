import { describe, expect, test } from "bun:test";
import { parseDashMsg, parseDeviceMsg, parseServerMsg } from "../shared/protocol.ts";
import { classify } from "./watch.ts";

describe("watch path classification", () => {
  test("working files are fs, repository state is git, noise is ignored", () => {
    expect(classify("src/app.ts")).toBe("fs");
    expect(classify("src"+String.fromCharCode(92)+"app.ts")).toBe("fs");
    expect(classify(".git/HEAD")).toBe("git");
    expect(classify(".git/refs/heads/main")).toBe("git");
    expect(classify(".git/index")).toBe("git");
    expect(classify(".git/MERGE_HEAD")).toBe("git");
    expect(classify(".git/index.lock")).toBeNull();
    expect(classify(".git/objects/ab/cdef")).toBeNull();
    expect(classify(".git"+String.fromCharCode(92)+"logs"+String.fromCharCode(92)+"HEAD")).toBeNull();
    expect(classify("node_modules/x/y.js")).toBeNull();
    expect(classify("pkg/node_modules/x.js")).toBeNull();
    expect(classify(".gitignore")).toBe("fs");
  });
});

describe("live messages are validated", () => {
  test("device events", () => {
    expect(parseDeviceMsg('{"t":"event","ws":"abc_1","ev":"fs"}')).toEqual({ t: "event", ws: "abc_1", ev: "fs" });
    expect(parseDeviceMsg('{"t":"event","ws":"a/b","ev":"fs"}')).toBeNull();
    expect(parseDeviceMsg('{"t":"event","ws":"abc","ev":"exec"}')).toBeNull();
  });
  test("server watch list", () => {
    expect(parseServerMsg('{"t":"watch","ws":["a","b"]}')).toEqual({ t: "watch", ws: ["a", "b"] });
    expect(parseServerMsg('{"t":"watch","ws":["../x"]}')).toBeNull();
    expect(parseServerMsg(JSON.stringify({ t: "watch", ws: Array(21).fill("a") }))).toBeNull();
  });
  test("dashboard subscriptions", () => {
    expect(parseDashMsg('{"t":"sub","items":[{"dev":"d1","ws":"w1"}]}')).toEqual({ t: "sub", items: [{ dev: "d1", ws: "w1" }] });
    expect(parseDashMsg('{"t":"sub","items":[]}')).toEqual({ t: "sub", items: [] });
    expect(parseDashMsg('{"t":"sub","items":[{"dev":"d1"}]}')).toBeNull();
    expect(parseDashMsg('{"t":"rpc"}')).toBeNull();
    expect(parseDashMsg("x".repeat(5000))).toBeNull();
  });
});
