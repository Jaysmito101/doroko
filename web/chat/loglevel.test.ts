import { expect, test } from "bun:test";
import { lineLevel } from "./loglevel.ts";
test("errors and warnings are told apart from lines that only mention the words", () => {
  for (const t of ["error[E0382]: borrow of moved value", "TypeError: x is not a function", "npm ERR! code 1", "Build failed in 3s", "thread 'main' panicked at src/main.rs", "2 errors, 0 warnings"]) expect(lineLevel(t)).toBe("error");
  for (const t of ["warning: unused variable", "WARN deprecated package", "0 errors, 3 warnings"]) expect(lineLevel(t)).toBe("warn");
  for (const t of ["   Compiling thiserror v2.0", "   Compiling error-code v3.3.2", "0 errors", "src/error.ts 4 kB", "154 pass, 0 failed", "built ./errors/index.js", "no warnings"]) expect(lineLevel(t)).toBe("");
});
