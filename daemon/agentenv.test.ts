import { afterEach, expect, test } from "bun:test";
import { agentEnv, expandWin, mergePath, parseEnvDump, parseRegQuery, resetAgentEnv } from "./agentenv.ts";

afterEach(() => resetAgentEnv());

test("reg query output is read, including names with spaces and empty-looking rows", () => {
  const out = [
    "", "HKEY_CURRENT_USER\\Environment",
    "    Path    REG_EXPAND_SZ    %USERPROFILE%\\.bun\\bin;C:\\Tools",
    "    TEMP    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Temp",
    "    JAVA_HOME    REG_SZ    C:\\Program Files\\Java\\jdk-21",
    "    Some Name    REG_SZ    x",
    "    Counter    REG_DWORD    0x1", "",
  ].join("\r\n");
  expect(parseRegQuery(out)).toEqual([
    { name: "Path", type: "REG_EXPAND_SZ", value: "%USERPROFILE%\\.bun\\bin;C:\\Tools" },
    { name: "TEMP", type: "REG_EXPAND_SZ", value: "%USERPROFILE%\\AppData\\Local\\Temp" },
    { name: "JAVA_HOME", type: "REG_SZ", value: "C:\\Program Files\\Java\\jdk-21" },
    { name: "Some Name", type: "REG_SZ", value: "x" },
  ]);
});

test("%VAR% is expanded case-insensitively; unknown ones are left as written", () => {
  expect(expandWin("%userprofile%\\bin;%NOPE%", { USERPROFILE: "C:\\Users\\me" })).toBe("C:\\Users\\me\\bin;%NOPE%");
});

test("PATH lists merge fresh-first without repeats or blanks", () => {
  expect(mergePath("C:\\new;C:\\a\\", "c:\\A;;C:\\old", ";", true)).toBe("C:\\new;C:\\a\\;C:\\old");
  expect(mergePath("/opt/homebrew/bin:/usr/bin", "/usr/bin:/bin", ":", false)).toBe("/opt/homebrew/bin:/usr/bin:/bin");
});

test("a login shell's env dump is read after the marker only", () => {
  const out = "Welcome!\nrandom rc output\n__M__\nPATH=/a:/b\0HOME=/home/me\0WEIRD=x=y\0";
  expect(parseEnvDump(out, "__M__")).toEqual({ PATH: "/a:/b", HOME: "/home/me", WEIRD: "x=y" });
  expect(parseEnvDump("no marker", "__M__")).toEqual({});
});

test("the agent gets the full environment, minus Doroko's own settings and nested-session markers", () => {
  const keep = { DOROKO_SECRET_TEST: process.env.DOROKO_SECRET_TEST, CLAUDECODE: process.env.CLAUDECODE, MY_TOOL_HOME: process.env.MY_TOOL_HOME };
  process.env.DOROKO_SECRET_TEST = "x"; process.env.CLAUDECODE = "1"; process.env.MY_TOOL_HOME = "/opt/tool";
  try {
    const env = agentEnv({ EXTRA: "1" });
    expect(env.MY_TOOL_HOME).toBe("/opt/tool");      // not on any allow-list: still passed through
    expect(env.DOROKO_SECRET_TEST).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.EXTRA).toBe("1");
    expect(Object.keys(env).filter((k) => k.toLowerCase() === "path")).toHaveLength(1);
  } finally {
    for (const [k, v] of Object.entries(keep)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
